import { HttpResponse, http } from "msw";
import config from "@/config";
import { createFastifyInstance } from "@/fastify-instance";
import InteractionModel from "@/models/interaction";
import InteractionBillingModel from "@/models/interaction-billing";
import ModelModel from "@/models/model";
import { afterEach, describe, expect, type TestFixtures, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { makePassthroughCredential } from "@/test/llm-proxy-credentials";
import { useMswServer } from "@/test/msw";
import { drainBackgroundWork } from "@/utils/background-work";
import openrouterProxyRoutes from "./openrouter";

setupTestCacheManager();
let server: ReturnType<typeof useMswServer>;

const SERVED = "anthropic/claude-sonnet-4.5";
// 12 input tokens at $3/M and 3 output tokens at $15/M.
const SERVED_COST = ((12 * 3 + 3 * 15) / 1_000_000).toFixed(10);

describe("OpenRouter router models", () => {
  server = useMswServer();
  const originalBaseUrl = config.llm.openrouter.baseUrl;
  const originalAccountingMode = config.llmProxy.usageAccountingMode;
  afterEach(() => {
    config.llm.openrouter.baseUrl = originalBaseUrl;
    config.llmProxy.usageAccountingMode = originalAccountingMode;
  });

  test.for([
    false,
    true,
  ])("an auto request is priced as the model that served it (stream: %s)", async (stream, {
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const { agentId, headers } = await setup({
      makeAgent,
      makeUser,
      makeMember,
    });
    stubCompletion(SERVED);

    const response = await send({ agentId, headers, stream });

    expect(response.statusCode, response.body).toBe(200);
    const { interaction, receipt } = await recorded();
    // The request is still the router's: Logs and model checks show what
    // the caller asked for.
    expect(interaction.model).toBe("openrouter/auto");
    expect(interaction.cost).toBe(SERVED_COST);
    expect(receipt).toMatchObject({
      status: "complete",
      cost: SERVED_COST,
      components: [
        expect.objectContaining({
          // Limits scoped to the router still count the request.
          model: "openrouter/auto",
          prices: expect.objectContaining({ input: "3", output: "15" }),
        }),
      ],
    });
  });

  test("an auto request whose served model has no price keeps the estimate", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const { agentId, headers } = await setup({
      makeAgent,
      makeUser,
      makeMember,
    });
    stubCompletion("example/unpriced-model");

    const response = await send({ agentId, headers, stream: false });

    expect(response.statusCode, response.body).toBe(200);
    const { receipt } = await recorded();
    expect(receipt.issues).toContain("estimated_model_price");
    expect(receipt.components).toEqual([
      expect.objectContaining({ model: "openrouter/auto" }),
    ]);
  });

  test("a priced model is never repriced as the model its reply names", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const { agentId, headers } = await setup({
      makeAgent,
      makeUser,
      makeMember,
    });
    await ModelModel.create({
      externalId: "openrouter/openai/gpt-5",
      provider: "openrouter",
      modelId: "openai/gpt-5",
      inputModalities: ["text"],
      outputModalities: ["text"],
      promptPricePerToken: "0.00000125",
      completionPricePerToken: "0.00001",
    });
    // The reply names a dated snapshot, as providers commonly do.
    stubCompletion("openai/gpt-5-2025-08-07");

    const response = await send({
      agentId,
      headers,
      stream: false,
      model: "openai/gpt-5",
    });

    expect(response.statusCode, response.body).toBe(200);
    const { interaction, receipt } = await recorded();
    expect(interaction.cost).toBe(
      ((12 * 1.25 + 3 * 10) / 1_000_000).toFixed(10),
    );
    expect(receipt.components).toEqual([
      expect.objectContaining({ model: "openai/gpt-5" }),
    ]);
  });
});

// =============================================================================
// Internal helpers
// =============================================================================

const BASE_URL = "https://openrouter-router.example.test/api/v1";

async function setup(
  fixtures: Pick<TestFixtures, "makeAgent" | "makeUser" | "makeMember">,
) {
  config.llm.openrouter.baseUrl = BASE_URL;
  config.llmProxy.usageAccountingMode = "enforce";
  const agent = await fixtures.makeAgent();
  const owner = await fixtures.makeUser();
  await fixtures.makeMember(owner.id, agent.organizationId);
  const token = await makePassthroughCredential({
    organizationId: agent.organizationId,
    ownerId: owner.id,
  });
  await ModelModel.create({
    externalId: `openrouter/${SERVED}`,
    provider: "openrouter",
    modelId: SERVED,
    inputModalities: ["text"],
    outputModalities: ["text"],
    promptPricePerToken: "0.000003",
    completionPricePerToken: "0.000015",
  });
  return {
    agentId: agent.id,
    headers: {
      authorization: "Bearer sk-or-test",
      "x-archestra-virtual-key": token,
    },
  };
}

/** An upstream that answers with `model` and no provider-reported cost. */
function stubCompletion(model: string) {
  const usage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 };
  server.use(
    http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
      const body = (await request.json()) as { stream?: boolean };
      if (!body.stream)
        return HttpResponse.json({
          id: "gen-router",
          object: "chat.completion",
          created: 1,
          model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Hello" },
              finish_reason: "stop",
            },
          ],
          usage,
        });
      const chunk = (delta: object, extra: object = {}) =>
        `data: ${JSON.stringify({
          id: "gen-router",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta, finish_reason: null }],
          ...extra,
        })}\n\n`;
      return new HttpResponse(
        [
          chunk({ role: "assistant", content: "Hello" }),
          `data: ${JSON.stringify({
            id: "gen-router",
            object: "chat.completion.chunk",
            created: 1,
            model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage,
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    }),
  );
}

async function send(params: {
  agentId: string;
  headers: Record<string, string>;
  stream: boolean;
  model?: string;
}) {
  const app = createFastifyInstance();
  await app.register(openrouterProxyRoutes);
  try {
    return await app.inject({
      method: "POST",
      url: `/v1/openrouter/${params.agentId}/chat/completions`,
      headers: params.headers,
      payload: {
        model: params.model ?? "openrouter/auto",
        messages: [{ role: "user", content: "Hello" }],
        stream: params.stream,
      },
    });
  } finally {
    await app.close();
  }
}

async function recorded() {
  await drainBackgroundWork();
  const {
    data: [interaction],
  } = await InteractionModel.findAllPaginated({ limit: 1, offset: 0 });
  const [receipt] = await InteractionBillingModel.findMany([interaction.id]);
  return { interaction, receipt: receipt.usage };
}
