import { HttpResponse, http } from "msw";
import config from "@/config";
import { createFastifyInstance } from "@/fastify-instance";
import ModelModel from "@/models/model";
import OrganizationModel from "@/models/organization";
import { afterEach, describe, expect, type TestFixtures, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { makePassthroughCredential } from "@/test/llm-proxy-credentials";
import { useMswServer } from "@/test/msw";
import { drainBackgroundWork } from "@/utils/background-work";
import openAiProxyRoutes from "./openai";
import openrouterProxyRoutes from "./openrouter";

setupTestCacheManager();
const server = useMswServer();

const OPENAI_URL = "https://openai-unpriced.example.test/v1";
const OPENROUTER_URL = "https://openrouter-unpriced.example.test/api/v1";

describe("blocking unpriced models", () => {
  const originalOpenAi = config.llm.openai.baseUrl;
  const originalOpenRouter = config.llm.openrouter.baseUrl;
  afterEach(() => {
    config.llm.openai.baseUrl = originalOpenAi;
    config.llm.openrouter.baseUrl = originalOpenRouter;
  });

  test("an unpriced model is served at the estimate while the setting is off", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const { organizationId, send, upstream } = await setup({
      makeAgent,
      makeUser,
      makeMember,
    });
    await addModel({ modelId: "unpriced-model" });

    const response = await send({ model: "unpriced-model" });

    expect(response.statusCode, response.body).toBe(200);
    expect(upstream.calls).toBe(1);
    expect(
      (await OrganizationModel.getById(organizationId))?.blockUnpricedModels,
    ).toBe(false);
  });

  test.for([false, true])(
    "an unpriced model is refused before it reaches the provider (stream: %s)",
    async (stream, { makeAgent, makeUser, makeMember }) => {
      const { organizationId, send, upstream } = await setup({
        makeAgent,
        makeUser,
        makeMember,
      });
      await addModel({ modelId: "unpriced-model" });
      await OrganizationModel.patch(organizationId, {
        blockUnpricedModels: true,
      });

      const response = await send({ model: "unpriced-model", stream });

      expect(response.statusCode, response.body).toBe(403);
      expect(response.json().error.message).toBe(
        'Model "unpriced-model" has no price, and this organization blocks requests to unpriced models. An administrator must set its input and output prices on the Models page.',
      );
      expect(upstream.calls).toBe(0);
    },
  );

  test("a model with a price is served while the setting is on", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const { organizationId, send, upstream } = await setup({
      makeAgent,
      makeUser,
      makeMember,
    });
    await addModel({
      modelId: "custom-priced-model",
      customPricePerMillionInput: "1",
      customPricePerMillionOutput: "2",
    });
    await addModel({
      modelId: "synced-priced-model",
      promptPricePerToken: "0.000001",
      completionPricePerToken: "0.000002",
    });
    await OrganizationModel.patch(organizationId, {
      blockUnpricedModels: true,
    });

    for (const model of ["custom-priced-model", "synced-priced-model"]) {
      const response = await send({ model });
      expect(response.statusCode, response.body).toBe(200);
    }
    expect(upstream.calls).toBe(2);
  });

  test("a model with only an input price is refused while the setting is on", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const { organizationId, send, upstream } = await setup({
      makeAgent,
      makeUser,
      makeMember,
    });
    await addModel({
      modelId: "half-priced-model",
      promptPricePerToken: "0.000001",
    });
    await OrganizationModel.patch(organizationId, {
      blockUnpricedModels: true,
    });

    const response = await send({ model: "half-priced-model" });

    expect(response.statusCode, response.body).toBe(403);
    expect(upstream.calls).toBe(0);
  });

  test("an OpenRouter router is served while the setting is on", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const { organizationId, headers, agentId } = await setup({
      makeAgent,
      makeUser,
      makeMember,
    });
    config.llm.openrouter.baseUrl = OPENROUTER_URL;
    await ModelModel.create({
      externalId: "openrouter/openrouter/auto",
      provider: "openrouter",
      modelId: "openrouter/auto",
      inputModalities: ["text"],
      outputModalities: ["text"],
    });
    await OrganizationModel.patch(organizationId, {
      blockUnpricedModels: true,
    });
    let calls = 0;
    server.use(
      http.post(`${OPENROUTER_URL}/chat/completions`, () => {
        calls++;
        return HttpResponse.json(completion("anthropic/claude-sonnet-4.5"));
      }),
    );

    const response = await inject(openrouterProxyRoutes, {
      url: `/v1/openrouter/${agentId}/chat/completions`,
      headers: { ...headers, authorization: "Bearer sk-or-test" },
      payload: {
        model: "openrouter/auto",
        messages: [{ role: "user", content: "Hello" }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(calls).toBe(1);
  });
});

// =============================================================================
// Internal helpers
// =============================================================================

async function setup(
  fixtures: Pick<TestFixtures, "makeAgent" | "makeUser" | "makeMember">,
) {
  config.llm.openai.baseUrl = OPENAI_URL;
  const agent = await fixtures.makeAgent();
  const owner = await fixtures.makeUser();
  await fixtures.makeMember(owner.id, agent.organizationId);
  const token = await makePassthroughCredential({
    organizationId: agent.organizationId,
    ownerId: owner.id,
  });
  const upstream = { calls: 0 };
  server.use(
    http.post(`${OPENAI_URL}/chat/completions`, async ({ request }) => {
      upstream.calls++;
      const body = (await request.json()) as {
        model: string;
        stream?: boolean;
      };
      if (!body.stream) return HttpResponse.json(completion(body.model));
      return new HttpResponse(
        [
          `data: ${JSON.stringify({
            id: "chatcmpl-unpriced",
            object: "chat.completion.chunk",
            created: 1,
            model: body.model,
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "Hello" },
                finish_reason: "stop",
              },
            ],
            usage: USAGE,
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    }),
  );
  const headers = {
    authorization: "Bearer sk-test",
    "x-archestra-virtual-key": token,
  };
  const send = (params: { model: string; stream?: boolean }) =>
    inject(openAiProxyRoutes, {
      url: `/v1/openai/${agent.id}/chat/completions`,
      headers,
      payload: {
        model: params.model,
        messages: [{ role: "user", content: "Hello" }],
        stream: params.stream ?? false,
      },
    });
  return {
    organizationId: agent.organizationId,
    agentId: agent.id,
    headers,
    send,
    upstream,
  };
}

async function addModel(
  params: { modelId: string } & Partial<
    Parameters<typeof ModelModel.create>[0]
  >,
) {
  await ModelModel.create({
    externalId: `openai/${params.modelId}`,
    provider: "openai",
    inputModalities: ["text"],
    outputModalities: ["text"],
    ...params,
  });
}

const USAGE = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 };

function completion(model: string) {
  return {
    id: "chatcmpl-unpriced",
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
    usage: USAGE,
  };
}

async function inject(
  routes: typeof openAiProxyRoutes,
  params: {
    url: string;
    headers: Record<string, string>;
    payload: Record<string, unknown>;
  },
) {
  const app = createFastifyInstance();
  await app.register(routes);
  try {
    return await app.inject({ method: "POST", ...params });
  } finally {
    await app.close();
    await drainBackgroundWork();
  }
}
