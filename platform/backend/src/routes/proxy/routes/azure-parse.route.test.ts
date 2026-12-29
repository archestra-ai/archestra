/**
 * Azure parse proxy route: a virtual key's Azure AI Foundry connection
 * reaches Cohere parse models at the resource's `/providers/cohere/v2/parse`,
 * with the connection's API key or its own Microsoft Entra ID identity, and
 * the call is logged as an `azure:parse` interaction, without the page image. The upstream is faked at the network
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

const RESOURCE = "https://parse-res.services.ai.azure.com";
const PARSE_ENDPOINT = `${RESOURCE}/providers/cohere/v2/parse`;
const PAGE_IMAGE = `data:image/png;base64,${Buffer.from("page").toString("base64")}`;

const PARSE_REQUEST = {
  model: "team-parse",
  document: { type: "image_url", image_url: PAGE_IMAGE },
  output_format: "markdown",
};

const PARSE_RESPONSE = {
  id: "10d9abd7-c4db-43b7-b794-2cd458af237a",
  pages: [
    {
      index: 0,
      type: "markdown",
      markdown: { content: "# Invoice 4471\n\nTotal: 42 USD" },
    },
  ],
  meta: { api_version: { version: "2" }, billed_units: { pages: 1 } },
  finish_reason: "COMPLETE",
};

describe("Azure parse proxy route", () => {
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
    "sends the connection's API key to the resource's parse endpoint and logs the markdown (agent path: %s)",
    async (withAgent, { makeSecret, makeLlmProviderApiKey }) => {
      const upstream = captureUpstream();
      const secret = await makeSecret({ secret: { apiKey: "azure-key" } });
      const key = await makeLlmProviderApiKey(agent.organizationId, secret.id, {
        provider: "azure",
        // The connection's chat base URL; parse goes to the resource root.
        baseUrl: `${RESOURCE}/openai/v1`,
      });

      const response = await send({
        virtualKey: await virtualKeyFor(key.id),
        withAgent,
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual(PARSE_RESPONSE);
      expect(upstream.requests).toEqual([
        { apiKey: "azure-key", body: PARSE_REQUEST },
      ]);
      const [interaction] = await InteractionModel.getAllInteractionsForProfile(
        agent.id,
      );
      expect(interaction).toMatchObject({
        type: "azure:parse",
        model: "team-parse",
        // Foundry bills parse per page, not in tokens.
        inputTokens: 0,
        outputTokens: 0,
      });
      // The page image is not kept in the log.
      expect(JSON.stringify(interaction.request)).not.toContain(
        Buffer.from("page").toString("base64"),
      );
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
        body: PARSE_REQUEST,
      },
    ]);
  });

  test("relays Foundry's status and message when it refuses the call", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    server.use(
      http.post(PARSE_ENDPOINT, () =>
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
      name: `azure-parse-${providerApiKeyId.slice(0, 8)}`,
      organizationId: agent.organizationId,
      providerApiKeys: [{ provider: "azure", providerApiKeyId }],
      ...accessGrants("org"),
    });
    return value;
  }

  function send(params: { virtualKey: string; withAgent?: boolean }) {
    return app.inject({
      method: "POST",
      url: `/v1/azure${params.withAgent ? `/${agent.id}` : ""}/providers/cohere/v2/parse`,
      // Non-loopback: the virtual key, not a localhost bypass, authorizes it.
      remoteAddress: "203.0.113.5",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${params.virtualKey}`,
      },
      payload: PARSE_REQUEST,
    });
  }

  function captureUpstream() {
    const requests: {
      apiKey: string | null;
      authorization?: string | null;
      body: unknown;
    }[] = [];
    server.use(
      http.post(PARSE_ENDPOINT, async ({ request }) => {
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
        return HttpResponse.json(PARSE_RESPONSE);
      }),
    );
    return { requests };
  }
});
