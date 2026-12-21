/**
 * Azure decisions proxy route: a virtual key's Azure AI Foundry connection
 * reaches Microsoft's decision models at the resource's
 * `/providers/microsoft/v1/systemone`, with the connection's API key or its
 * own Microsoft Entra ID identity, and the call is logged as an
 * `azure:decisions` interaction. The upstream is faked at the network
 * boundary, so the real adapter and HTTP client run.
 */

import { eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";
import config from "@/config";
import db, { schema } from "@/database";
import { createFastifyInstance } from "@/fastify-instance";
import { InteractionModel, VirtualApiKeyModel } from "@/models";
import authRoutes from "@/routes/auth";
import {
  accessGrants,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "@/test";
import { useMswServer } from "@/test/msw";
import type { Agent, AzureIdentity } from "@/types";
import azureProxyRoutes from "./azure";

const { tokenIdentities } = vi.hoisted(() => ({
  tokenIdentities: [] as (AzureIdentity | null | undefined)[],
}));

vi.mock("@/clients/azure-openai-credentials", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/clients/azure-openai-credentials")
  >()),
  getAzureCognitiveServicesBearerTokenProvider: (
    identity?: AzureIdentity | null,
  ) => {
    tokenIdentities.push(identity);
    return async () => "entra-token";
  },
}));

const RESOURCE = "https://decide-res.services.ai.azure.com";
const DECISIONS_ENDPOINT = `${RESOURCE}/providers/microsoft/v1/systemone`;

const DECISIONS_REQUEST = {
  model: "decision-1-1",
  state: { ticket: "My card was charged twice for order #4471." },
  questions: {
    is_billing: { type: "noul", instructions: "Is this about billing?" },
    category: {
      type: "choice",
      instructions: "Which queue handles it?",
      criteria: { billing: "Payments", shipping: "Delivery" },
    },
    urgency: {
      type: "score",
      instructions: "How urgent is it?",
      criteria: ["not urgent", "somewhat urgent", "very urgent"],
    },
  },
};

const DECISIONS_RESPONSE = {
  model: "microsoft-decision-1.1",
  answers: {
    is_billing: { type: "noul", noul: 0.94 },
    category: {
      type: "choice",
      choice: "billing",
      probabilities: { billing: 0.99, shipping: 0.01 },
    },
    urgency: {
      type: "score",
      score: 1.4,
      probabilities: { "0": 0.05, "1": 0.5, "2": 0.45 },
    },
  },
  usage: { input_tokens: 130, output_tokens: 3 },
};

describe("Azure decisions proxy route", () => {
  const server = useMswServer();
  const entraIdEnabled = config.llm.azure.entraIdEnabled;
  let app: Awaited<ReturnType<typeof createFastifyInstance>>;
  let agent: Agent;

  beforeEach(async ({ makeAgent }) => {
    tokenIdentities.length = 0;
    config.llmProxy.plugins = [];
    app = createFastifyInstance();
    await app.register(authRoutes);
    await app.register(azureProxyRoutes);
    agent = await makeAgent({ agentType: "llm_proxy", isDefault: true });
  });

  afterEach(async () => {
    config.llm.azure.entraIdEnabled = entraIdEnabled;
    await app.close();
  });

  test.for([false, true])(
    "sends the connection's API key to the resource's decisions endpoint and logs the decision (agent path: %s)",
    async (withAgent, { makeSecret, makeLlmProviderApiKey }) => {
      const upstream = captureUpstream();
      const secret = await makeSecret({ secret: { apiKey: "azure-key" } });
      const key = await makeLlmProviderApiKey(agent.organizationId, secret.id, {
        provider: "azure",
        // The connection's chat base URL; decisions go to the resource root.
        baseUrl: `${RESOURCE}/openai/v1`,
      });

      const response = await send({
        virtualKey: await virtualKeyFor(key.id),
        withAgent,
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual(DECISIONS_RESPONSE);
      expect(upstream.requests).toEqual([
        { apiKey: "azure-key", body: DECISIONS_REQUEST },
      ]);
      const [interaction] = await InteractionModel.getAllInteractionsForProfile(
        agent.id,
      );
      expect(interaction).toMatchObject({
        type: "azure:decisions",
        model: "decision-1-1",
        inputTokens: 130,
        outputTokens: 3,
      });
    },
  );

  test("signs in as the keyless connection's own Entra identity", async ({
    makeLlmProviderApiKey,
  }) => {
    config.llm.azure.entraIdEnabled = true;
    const upstream = captureUpstream();
    const identity = {
      tenantId: "11111111-1111-4111-8111-111111111111",
      clientId: "22222222-2222-4222-8222-222222222222",
    };
    const key = await makeLlmProviderApiKey(agent.organizationId, null, {
      provider: "azure",
      baseUrl: `${RESOURCE}/openai/v1`,
    });
    await db
      .update(schema.llmProviderApiKeysTable)
      .set({ azureIdentity: identity })
      .where(eq(schema.llmProviderApiKeysTable.id, key.id));

    const response = await send({ virtualKey: await virtualKeyFor(key.id) });

    expect(response.statusCode, response.body).toBe(200);
    expect(tokenIdentities).toEqual([identity]);
    expect(upstream.requests).toEqual([
      {
        apiKey: null,
        authorization: "Bearer entra-token",
        body: DECISIONS_REQUEST,
      },
    ]);
  });

  test("relays Foundry's status and message when it refuses the call", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    server.use(
      http.post(DECISIONS_ENDPOINT, () =>
        HttpResponse.json(
          {
            error: {
              code: "DeploymentNotFound",
              message: "The API deployment for this resource does not exist.",
            },
          },
          { status: 404 },
        ),
      ),
    );
    const secret = await makeSecret({ secret: { apiKey: "azure-key" } });
    const key = await makeLlmProviderApiKey(agent.organizationId, secret.id, {
      provider: "azure",
      baseUrl: `${RESOURCE}/openai/v1`,
    });

    const response = await send({ virtualKey: await virtualKeyFor(key.id) });

    expect(response.statusCode).toBe(404);
    expect(response.body).toContain("deployment for this resource");
  });

  async function virtualKeyFor(providerApiKeyId: string) {
    const { value } = await VirtualApiKeyModel.create({
      name: `azure-decisions-${providerApiKeyId.slice(0, 8)}`,
      organizationId: agent.organizationId,
      providerApiKeys: [{ provider: "azure", providerApiKeyId }],
      ...accessGrants("org"),
    });
    return value;
  }

  function send(params: { virtualKey: string; withAgent?: boolean }) {
    return app.inject({
      method: "POST",
      url: `/v1/azure${params.withAgent ? `/${agent.id}` : ""}/providers/microsoft/v1/systemone`,
      // Non-loopback: the virtual key, not a localhost bypass, authorizes it.
      remoteAddress: "203.0.113.5",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${params.virtualKey}`,
      },
      payload: DECISIONS_REQUEST,
    });
  }

  function captureUpstream() {
    const requests: {
      apiKey: string | null;
      authorization?: string | null;
      body: unknown;
    }[] = [];
    server.use(
      http.post(DECISIONS_ENDPOINT, async ({ request }) => {
        const apiKey = request.headers.get("api-key");
        requests.push({
          apiKey,
          // A key connection's bearer is the SDK's echo of the key; only a
          // keyless connection's bearer carries the identity.
          ...(apiKey
            ? {}
            : { authorization: request.headers.get("authorization") }),
          body: await request.json(),
        });
        return HttpResponse.json(DECISIONS_RESPONSE);
      }),
    );
    return { requests };
  }
});
