import Fastify from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";
import config from "@/config";
import { AgentModel, ModelPoolModel, VirtualApiKeyModel } from "@/models";
import * as gatewayUtils from "@/routes/mcp-gateway/utils";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { makePassthroughCredential } from "@/test/llm-proxy-credentials";
import { useMswServer } from "@/test/msw";
import anthropicProxyRoutes from "./anthropic";

const server = useMswServer();
setupTestCacheManager();

test.for([
  { token: "sk-ant-oat01-subscription", subscription: true },
  { token: "sk-ant-api03-metered", subscription: false },
])(
  "discovers models for a bearer credential (subscription=$subscription)",
  async ({ token, subscription }, { makeAgent, makeUser, makeMember }) => {
    const agent = await makeAgent();
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughToken = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });
    config.llm.anthropic.baseUrl = "https://api.anthropic.com";
    config.llm.anthropic.vertexAi.enabled = false;
    server.use(
      http.get("https://api.anthropic.com/v1/models", ({ request }) => {
        const headers = request.headers;
        const authenticated = subscription
          ? headers.get("authorization") === `Bearer ${token}` &&
            headers.get("x-api-key") === null &&
            headers
              .get("anthropic-beta")
              ?.split(",")
              .includes("oauth-2025-04-20")
          : headers.get("x-api-key") === token &&
            headers.get("authorization") === null;
        if (!authenticated) {
          return HttpResponse.json(
            { error: "Invalid credential transport" },
            { status: 401 },
          );
        }
        return HttpResponse.json({
          data: [
            { id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" },
          ],
          has_more: false,
        });
      }),
    );

    const app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(anthropicProxyRoutes);
    try {
      const response = await app.inject({
        method: "GET",
        url: `/v1/anthropic/${agent.id}/v1/models`,
        headers: {
          authorization: `Bearer ${token}`,
          "x-archestra-virtual-key": passthroughToken,
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        data: [
          {
            type: "model",
            id: "claude-sonnet-4-6",
            display_name: "Claude Sonnet 4.6",
          },
        ],
        has_more: false,
      });
    } finally {
      await app.close();
    }
  },
);

// Claude Code and Claude Desktop discover models from this endpoint. A caller
// that reaches Claude only through model pools must see those pools here, the
// same names it may send to `/v1/messages`, rather than an error.
describe("model pools for a caller with no Anthropic key", () => {
  const upstreamCalls: string[] = [];
  const listModels = async (agentId: string, token: string) => {
    config.llm.anthropic.baseUrl = "https://api.anthropic.com";
    config.llm.anthropic.vertexAi.enabled = false;
    server.use(
      http.get("https://api.anthropic.com/v1/models", ({ request }) => {
        upstreamCalls.push(request.url);
        return HttpResponse.json(
          { error: { type: "authentication_error" } },
          { status: 401 },
        );
      }),
    );
    const app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(anthropicProxyRoutes);
    try {
      return await app.inject({
        method: "GET",
        url: `/v1/anthropic/${agentId}/v1/models`,
        headers: {
          authorization: `Bearer ${token}`,
          "anthropic-version": "2023-06-01",
        },
      });
    } finally {
      await app.close();
    }
  };
  const makePool = (params: {
    organizationId: string;
    name: string;
    providerApiKeyId: string;
    enabled?: boolean;
  }) =>
    ModelPoolModel.create({
      organizationId: params.organizationId,
      input: {
        name: params.name,
        members: [
          {
            providerApiKeyId: params.providerApiKeyId,
            modelId: "gpt-4o-mini",
            priority: 1,
            weight: 1,
            enabled: params.enabled ?? true,
          },
        ],
      },
    });

  beforeEach(() => {
    upstreamCalls.length = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("lists the pools a pool-only virtual key was given", async ({
    makeAgent,
    makeLlmProviderApiKey,
    makeSecret,
  }) => {
    const agent = await makeAgent();
    const organizationId = agent.organizationId;
    const member = await makeLlmProviderApiKey(
      organizationId,
      (await makeSecret({ secret: { apiKey: "sk-member" } })).id,
      { provider: "openai" },
    );
    const { value, virtualKey } = await VirtualApiKeyModel.create({
      organizationId,
      name: "Claude Code",
      providerApiKeys: [],
    });
    const granted = await makePool({
      organizationId,
      name: "claude-team",
      providerApiKeyId: member.id,
    });
    const disabled = await makePool({
      organizationId,
      name: "claude-disabled",
      providerApiKeyId: member.id,
      enabled: false,
    });
    await makePool({
      organizationId,
      name: "claude-other-team",
      providerApiKeyId: member.id,
    });
    await ModelPoolModel.setPoolsForVirtualApiKey({
      organizationId,
      virtualApiKeyId: virtualKey.id,
      poolIds: [granted.id, disabled.id],
    });

    const response = await listModels(agent.id, value);

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      data: [
        {
          type: "model",
          id: "claude-team",
          display_name: "claude-team",
          created_at: granted.createdAt.toISOString(),
        },
      ],
      has_more: false,
    });
    expect(upstreamCalls).toEqual([]);
  });

  test("lists the pools an identity provider's user may use", async ({
    makeIdentityProvider,
    makeLlmProviderApiKey,
    makeMember,
    makeOrganization,
    makeSecret,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const user = await makeUser();
    await makeMember(user.id, organizationId);
    const makeKey = async (name: string, preset: "use" | "view") =>
      makeLlmProviderApiKey(
        organizationId,
        (await makeSecret({ secret: { apiKey: name } })).id,
        {
          provider: "openai",
          name,
          access: { users: [user.id], preset },
          isPrimary: false,
        },
      );
    const allowed = await makePool({
      organizationId,
      name: "claude-allowed",
      providerApiKeyId: (await makeKey("sk-pool", "use")).id,
    });
    await makePool({
      organizationId,
      name: "claude-restricted",
      providerApiKeyId: (await makeKey("sk-restricted", "view")).id,
    });
    const idp = await makeIdentityProvider(organizationId);
    const proxy = await AgentModel.setOrgLlmProxyIdentityProvider({
      organizationId,
      identityProviderId: idp.id,
    });
    vi.spyOn(gatewayUtils, "validateExternalIdpToken").mockResolvedValue({
      tokenId: "test-idp-token",
      teamId: null,
      isOrganizationToken: false,
      organizationId,
      userId: user.id,
    });

    const response = await listModels(proxy.id, "valid.test.jwt");

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      data: [
        {
          type: "model",
          id: "claude-allowed",
          display_name: "claude-allowed",
          created_at: allowed.createdAt.toISOString(),
        },
      ],
      has_more: false,
    });
    expect(upstreamCalls).toEqual([]);
  });
});
