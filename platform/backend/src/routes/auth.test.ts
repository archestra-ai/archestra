import { createHash } from "node:crypto";
import {
  IDENTITY_PROVIDER_ID,
  LLM_PROXY_OAUTH_SCOPE,
  MCP_GATEWAY_OAUTH_SCOPE,
} from "@archestra/shared";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import { auth as betterAuth } from "@/auth/better-auth";
import config from "@/config";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import LlmOauthClientModel from "@/models/llm-oauth-client";
import McpOauthClientModel from "@/models/mcp-oauth-client";
import OAuthAccessTokenModel from "@/models/oauth-access-token";
import OAuthClientModel from "@/models/oauth-client";
import OrganizationModel from "@/models/organization";
import {
  appConnectorAudienceRef,
  buildConnectorResourceUri,
} from "@/services/apps/app-connector-resource";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";

setupTestCacheManager();

describe("auth routes", () => {
  let app: FastifyInstanceWithZod;

  beforeEach(async () => {
    // better-auth's own request handler is the boundary these routes wrap.
    vi.spyOn(betterAuth, "handler").mockReturnValue(undefined as never);
    app = createFastifyInstance();
    const { default: authRoutes } = await import("./auth");
    await app.register(authRoutes);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  test("relays better-auth's answer to a remove-member request without a body", async () => {
    vi.mocked(betterAuth.handler).mockResolvedValue(
      new Response(JSON.stringify({ message: "Invalid body" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/organization/remove-member",
    });

    expect(response.statusCode).toBe(400);
    expect(betterAuth.handler).toHaveBeenCalledOnce();
  });

  test("does not forward direct SSO provider registration", async () => {
    vi.mocked(betterAuth.handler).mockResolvedValue(
      new Response("{}", { status: 200 }),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/sso/register",
      payload: { providerId: "personal-provider" },
    });

    expect(response.statusCode).toBe(404);
    expect(betterAuth.handler).not.toHaveBeenCalled();
  });

  test("does not relay session cookies from a rejected SSO callback", async () => {
    vi.mocked(betterAuth.handler).mockResolvedValue(
      new Response(JSON.stringify({ message: "Sign-in denied" }), {
        status: 403,
        headers: {
          "content-type": "application/json",
          "set-cookie": "archestra.session_token=fake; HttpOnly; Path=/",
        },
      }),
    );

    const response = await app.inject({
      method: "GET",
      url: "/api/auth/sso/callback/test-provider?code=fake",
    });

    expect(response.statusCode).toBe(403);
    expect(response.headers["set-cookie"]).toBeUndefined();
  });

  test("applies organization OAuth token lifetime to OAuth 2.1 token responses", async ({
    makeAgent,
    makeOAuthAccessToken,
    makeOAuthClient,
    makeOrganization,
    makeUser,
  }) => {
    const user = await makeUser();
    const organization = await makeOrganization();
    await OrganizationModel.patch(organization.id, {
      oauthAccessTokenLifetimeSeconds: 604_800,
    });
    const agent = await makeAgent({ organizationId: organization.id });
    const client = await makeOAuthClient({ userId: user.id });
    const rawAccessToken = "standard-oauth-access-token";
    const tokenHash = createHash("sha256")
      .update(rawAccessToken)
      .digest("base64url");
    await makeOAuthAccessToken(client.clientId, user.id, {
      token: tokenHash,
      expiresAt: new Date("2026-01-01T01:00:00.000Z"),
    });
    const issuedAtSeconds = 1_767_225_600;
    const betterAuthHandler = vi.mocked(betterAuth.handler);
    betterAuthHandler.mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: rawAccessToken,
          token_type: "Bearer",
          expires_in: 3_600,
          expires_at: issuedAtSeconds + 3_600,
          scope: "mcp",
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
          },
        },
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/token",
      payload: {
        grant_type: "authorization_code",
        client_id: client.clientId,
        code: "auth-code",
        // Build the resource on the configured issuer origin (not a hardcoded
        // localhost) so the lifetime lookup's origin check in
        // getProfileIdFromResource resolves the gateway regardless of whether a
        // local .env points the frontend origin at a tunnel domain.
        resource: `${new URL(config.frontendBaseUrl).origin}/v1/mcp/${agent.id}`,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      access_token: rawAccessToken,
      expires_in: 604_800,
      expires_at: issuedAtSeconds + 604_800,
    });

    const forwardedRequest = betterAuthHandler.mock.calls[0]?.[0] as Request;
    expect(await forwardedRequest.clone().json()).not.toHaveProperty(
      "resource",
    );

    const storedToken = await OAuthAccessTokenModel.getByTokenHash(tokenHash);
    expect(storedToken?.expiresAt).toEqual(
      new Date((issuedAtSeconds + 604_800) * 1000),
    );
  });

  test("issues LLM OAuth client access tokens with client credentials", async ({
    makeLlmProviderApiKey,
    makeOrganization,
    makeSecret,
  }) => {
    const organization = await makeOrganization();
    await OrganizationModel.patch(organization.id, {
      oauthAccessTokenLifetimeSeconds: 31_536_000,
    });
    const secret = await makeSecret({ secret: { apiKey: "sk-openai" } });
    const providerKey = await makeLlmProviderApiKey(
      organization.id,
      secret.id,
      { provider: "openai" },
    );
    const { oauthClient, clientSecret } = await LlmOauthClientModel.create({
      organizationId: organization.id,
      authorId: crypto.randomUUID(),
      name: "Backend Service",
      providerApiKeys: [
        { provider: "openai", providerApiKeyId: providerKey.id },
      ],
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/token",
      payload: {
        grant_type: "client_credentials",
        client_id: oauthClient.clientId,
        client_secret: clientSecret,
        scope: LLM_PROXY_OAUTH_SCOPE,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      scope: LLM_PROXY_OAUTH_SCOPE,
    });
    expect(response.json().access_token).toMatch(/^llm_at_/);

    const tokenHash = createHash("sha256")
      .update(response.json().access_token)
      .digest("base64url");
    const storedToken = await OAuthAccessTokenModel.getByTokenHash(tokenHash);
    expect(storedToken?.clientId).toBe(oauthClient.clientId);
    expect(storedToken?.userId).toBeNull();
    expect(storedToken?.scopes).toEqual([LLM_PROXY_OAUTH_SCOPE]);
  });

  test("rejects LLM OAuth client credentials with an invalid secret", async ({
    makeLlmProviderApiKey,
    makeOrganization,
    makeSecret,
  }) => {
    const organization = await makeOrganization();
    const secret = await makeSecret({ secret: { apiKey: "sk-openai" } });
    const providerKey = await makeLlmProviderApiKey(
      organization.id,
      secret.id,
      { provider: "openai" },
    );
    const { oauthClient } = await LlmOauthClientModel.create({
      organizationId: organization.id,
      authorId: crypto.randomUUID(),
      name: "Backend Service",
      providerApiKeys: [
        { provider: "openai", providerApiKeyId: providerKey.id },
      ],
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/token",
      payload: {
        grant_type: "client_credentials",
        client_id: oauthClient.clientId,
        client_secret: "wrong-secret",
        scope: LLM_PROXY_OAUTH_SCOPE,
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "invalid_client" });
  });

  test("rejects LLM OAuth client credentials without the proxy scope", async ({
    makeLlmProviderApiKey,
    makeOrganization,
    makeSecret,
  }) => {
    const organization = await makeOrganization();
    const secret = await makeSecret({ secret: { apiKey: "sk-openai" } });
    const providerKey = await makeLlmProviderApiKey(
      organization.id,
      secret.id,
      { provider: "openai" },
    );
    const { oauthClient, clientSecret } = await LlmOauthClientModel.create({
      organizationId: organization.id,
      authorId: crypto.randomUUID(),
      name: "Backend Service",
      providerApiKeys: [
        { provider: "openai", providerApiKeyId: providerKey.id },
      ],
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/token",
      payload: {
        grant_type: "client_credentials",
        client_id: oauthClient.clientId,
        client_secret: clientSecret,
        scope: "mcp",
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: "invalid_scope",
      error_description: "Request only scopes granted to this OAuth client",
    });
  });

  test("issues an MCP OAuth client credentials access token", async ({
    makeAgent,
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const gateway = await makeAgent({
      organizationId: organization.id,
      agentType: "mcp_gateway",
    });
    const { oauthClient, clientSecret } = await McpOauthClientModel.create({
      organizationId: organization.id,
      authorId: crypto.randomUUID(),
      name: "Backend Service",
      allowedGatewayIds: [gateway.id],
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/token",
      payload: {
        grant_type: "client_credentials",
        client_id: oauthClient.clientId,
        client_secret: clientSecret,
        scope: MCP_GATEWAY_OAUTH_SCOPE,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      scope: MCP_GATEWAY_OAUTH_SCOPE,
    });
    expect(response.json().access_token).toMatch(/^mcp_at_/);

    const tokenHash = createHash("sha256")
      .update(response.json().access_token)
      .digest("base64url");
    const storedToken = await OAuthAccessTokenModel.getByTokenHash(tokenHash);
    expect(storedToken?.clientId).toBe(oauthClient.clientId);
    expect(storedToken?.userId).toBeNull();
    expect(storedToken?.scopes).toEqual([MCP_GATEWAY_OAUTH_SCOPE]);
    expect(storedToken?.referenceId).toBe(`oauth-client:${oauthClient.id}`);
  });

  test("forwards client_secret_basic credentials to better-auth as client_secret_post on the authorization_code grant", async ({
    makeOrganization,
  }) => {
    // A confidential native client (e.g. Claude Desktop) authenticates the token
    // request with `Authorization: Basic base64(client_id:client_secret)`. Our
    // better-auth apiKey plugin reads API keys from the Authorization header
    // (config.api.apiKeyAuthorizationHeaderName), so it would intercept and
    // reject that header as an invalid API key before the OAuth token handler
    // runs. The handler must instead lift the Basic credentials into the body
    // and drop the Authorization header so the request authenticates as
    // client_secret_post.
    const organization = await makeOrganization();
    const { oauthClient, clientSecret } = await McpOauthClientModel.create({
      organizationId: organization.id,
      authorId: crypto.randomUUID(),
      name: "Native Client",
      grantType: "authorization_code",
      redirectUris: ["http://127.0.0.1:53280/callback"],
    });

    let forwardedRequest: Request | undefined;
    vi.mocked(betterAuth.handler).mockImplementation(async (req: Request) => {
      forwardedRequest = req;
      return new Response(
        JSON.stringify({
          access_token: "native-client-access-token",
          token_type: "Bearer",
          expires_in: 3_600,
          scope: MCP_GATEWAY_OAUTH_SCOPE,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const basic = Buffer.from(
      `${oauthClient.clientId}:${clientSecret}`,
    ).toString("base64");
    const response = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/token",
      headers: { authorization: `Basic ${basic}` },
      payload: {
        grant_type: "authorization_code",
        code: "auth-code",
        code_verifier: "verifier",
        redirect_uri: "http://127.0.0.1:53280/callback",
      },
    });

    expect(response.statusCode).toBe(200);
    if (!forwardedRequest) {
      throw new Error("better-auth handler was not called");
    }
    // The Authorization header must not reach better-auth, or the apiKey plugin
    // rejects it before the OAuth client is authenticated.
    expect(forwardedRequest.headers.get("authorization")).toBeNull();
    // The credentials are carried in the body as client_secret_post instead.
    const forwardedBody = JSON.parse(await forwardedRequest.text());
    expect(forwardedBody.client_id).toBe(oauthClient.clientId);
    expect(forwardedBody.client_secret).toBe(clientSecret);
  });

  test("rejects MCP OAuth client credentials with an invalid secret", async ({
    makeAgent,
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const gateway = await makeAgent({
      organizationId: organization.id,
      agentType: "mcp_gateway",
    });
    const { oauthClient } = await McpOauthClientModel.create({
      organizationId: organization.id,
      authorId: crypto.randomUUID(),
      name: "Backend Service",
      allowedGatewayIds: [gateway.id],
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/token",
      payload: {
        grant_type: "client_credentials",
        client_id: oauthClient.clientId,
        client_secret: "wrong-secret",
        scope: MCP_GATEWAY_OAUTH_SCOPE,
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "invalid_client" });
  });

  test("rejects MCP OAuth client credentials without the mcp scope", async ({
    makeAgent,
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const gateway = await makeAgent({
      organizationId: organization.id,
      agentType: "mcp_gateway",
    });
    const { oauthClient, clientSecret } = await McpOauthClientModel.create({
      organizationId: organization.id,
      authorId: crypto.randomUUID(),
      name: "Backend Service",
      allowedGatewayIds: [gateway.id],
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/token",
      payload: {
        grant_type: "client_credentials",
        client_id: oauthClient.clientId,
        client_secret: clientSecret,
        scope: LLM_PROXY_OAUTH_SCOPE,
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: "invalid_scope",
      error_description: "Request only scopes granted to this OAuth client",
    });
  });

  test("applies organization OAuth token lifetime to user LLM proxy token responses", async ({
    makeMember,
    makeOAuthAccessToken,
    makeOAuthClient,
    makeOrganization,
    makeUser,
  }) => {
    const user = await makeUser();
    const organization = await makeOrganization();
    await makeMember(user.id, organization.id);
    await OrganizationModel.patch(organization.id, {
      oauthAccessTokenLifetimeSeconds: 31_536_000,
    });
    const client = await makeOAuthClient({ userId: user.id });
    const rawAccessToken = "model-router-user-oauth-access-token";
    const tokenHash = createHash("sha256")
      .update(rawAccessToken)
      .digest("base64url");
    await makeOAuthAccessToken(client.clientId, user.id, {
      token: tokenHash,
      expiresAt: new Date("2026-01-01T01:00:00.000Z"),
    });
    vi.mocked(betterAuth.handler).mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: rawAccessToken,
          token_type: "Bearer",
          expires_in: 3_600,
          scope: `openid profile email ${LLM_PROXY_OAUTH_SCOPE}`,
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
          },
        },
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/token",
      payload: {
        grant_type: "authorization_code",
        client_id: client.clientId,
        code: "auth-code",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      access_token: rawAccessToken,
      expires_in: 31_536_000,
      scope: `openid profile email ${LLM_PROXY_OAUTH_SCOPE}`,
    });

    const storedToken = await OAuthAccessTokenModel.getByTokenHash(tokenHash);
    expect(storedToken?.expiresAt.getTime()).toBeGreaterThan(
      Date.now() + 31_535_000 * 1000,
    );
  });

  test("applies OAuth token lifetime when resource uses the token endpoint origin", async ({
    makeAgent,
    makeOAuthAccessToken,
    makeOAuthClient,
    makeOrganization,
    makeUser,
  }) => {
    const user = await makeUser();
    const organization = await makeOrganization();
    await OrganizationModel.patch(organization.id, {
      oauthAccessTokenLifetimeSeconds: 31_536_000,
    });
    const agent = await makeAgent({ organizationId: organization.id });
    const client = await makeOAuthClient({ userId: user.id });
    const rawAccessToken = "inspector-oauth-access-token";
    const tokenHash = createHash("sha256")
      .update(rawAccessToken)
      .digest("base64url");
    await makeOAuthAccessToken(client.clientId, user.id, {
      token: tokenHash,
      expiresAt: new Date("2026-01-01T01:00:00.000Z"),
    });
    vi.mocked(betterAuth.handler).mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: rawAccessToken,
          token_type: "Bearer",
          expires_in: 3_600,
          scope: "mcp",
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
          },
        },
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/token",
      headers: {
        host: "localhost:9000",
      },
      payload: {
        grant_type: "authorization_code",
        client_id: client.clientId,
        code: "auth-code",
        resource: `http://localhost:9000/v1/mcp/${agent.id}`,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      access_token: rawAccessToken,
      expires_in: 31_536_000,
    });
  });

  test("applies OAuth token lifetime for HTTPS token endpoint origin behind proxy", async ({
    makeAgent,
    makeOAuthAccessToken,
    makeOAuthClient,
    makeOrganization,
    makeUser,
  }) => {
    const user = await makeUser();
    const organization = await makeOrganization();
    await OrganizationModel.patch(organization.id, {
      oauthAccessTokenLifetimeSeconds: 31_536_000,
    });
    const agent = await makeAgent({ organizationId: organization.id });
    const client = await makeOAuthClient({ userId: user.id });
    const rawAccessToken = "https-inspector-oauth-access-token";
    const tokenHash = createHash("sha256")
      .update(rawAccessToken)
      .digest("base64url");
    await makeOAuthAccessToken(client.clientId, user.id, {
      token: tokenHash,
      expiresAt: new Date("2026-01-01T01:00:00.000Z"),
    });
    vi.mocked(betterAuth.handler).mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: rawAccessToken,
          token_type: "Bearer",
          expires_in: 3_600,
          scope: "mcp",
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
          },
        },
      ),
    );

    const originalTrustProxy = config.api.trustProxy;
    const originalAllowlist = process.env.ARCHESTRA_API_BASE_URL;
    config.api.trustProxy = true;
    process.env.ARCHESTRA_API_BASE_URL = "https://backend.example.com";
    await app.close();
    app = await createAuthTestApp();

    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/oauth2/token",
        headers: {
          host: "backend.example.com",
          "x-forwarded-proto": "https",
        },
        payload: {
          grant_type: "authorization_code",
          client_id: client.clientId,
          code: "auth-code",
          resource: `https://backend.example.com/v1/mcp/${agent.id}`,
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        access_token: rawAccessToken,
        expires_in: 31_536_000,
      });
    } finally {
      config.api.trustProxy = originalTrustProxy;
      if (originalAllowlist === undefined) {
        delete process.env.ARCHESTRA_API_BASE_URL;
      } else {
        process.env.ARCHESTRA_API_BASE_URL = originalAllowlist;
      }
    }
  });

  test("ignores forwarded resource origin when proxy trust is disabled", async ({
    makeAgent,
    makeOAuthAccessToken,
    makeOAuthClient,
    makeOrganization,
    makeUser,
  }) => {
    const user = await makeUser();
    const organization = await makeOrganization();
    await OrganizationModel.patch(organization.id, {
      oauthAccessTokenLifetimeSeconds: 31_536_000,
    });
    const agent = await makeAgent({ organizationId: organization.id });
    const client = await makeOAuthClient({ userId: user.id });
    const rawAccessToken = "untrusted-forwarded-host-oauth-access-token";
    const tokenHash = createHash("sha256")
      .update(rawAccessToken)
      .digest("base64url");
    await makeOAuthAccessToken(client.clientId, user.id, {
      token: tokenHash,
      expiresAt: new Date("2026-01-01T01:00:00.000Z"),
    });
    vi.mocked(betterAuth.handler).mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: rawAccessToken,
          token_type: "Bearer",
          expires_in: 3_600,
          scope: "mcp",
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
          },
        },
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/token",
      headers: {
        host: "localhost:9000",
        "x-forwarded-host": "gateway.example.com",
        "x-forwarded-proto": "https",
      },
      payload: {
        grant_type: "authorization_code",
        client_id: client.clientId,
        code: "auth-code",
        resource: `https://gateway.example.com/v1/mcp/${agent.id}`,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      access_token: rawAccessToken,
      expires_in: 3_600,
    });
  });

  test("applies OAuth token lifetime when forwarded host is the resource origin", async ({
    makeAgent,
    makeOAuthAccessToken,
    makeOAuthClient,
    makeOrganization,
    makeUser,
  }) => {
    const user = await makeUser();
    const organization = await makeOrganization();
    await OrganizationModel.patch(organization.id, {
      oauthAccessTokenLifetimeSeconds: 31_536_000,
    });
    const agent = await makeAgent({ organizationId: organization.id });
    const client = await makeOAuthClient({ userId: user.id });
    const rawAccessToken = "forwarded-host-oauth-access-token";
    const tokenHash = createHash("sha256")
      .update(rawAccessToken)
      .digest("base64url");
    await makeOAuthAccessToken(client.clientId, user.id, {
      token: tokenHash,
      expiresAt: new Date("2026-01-01T01:00:00.000Z"),
    });
    vi.mocked(betterAuth.handler).mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: rawAccessToken,
          token_type: "Bearer",
          expires_in: 3_600,
          scope: "mcp",
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
          },
        },
      ),
    );

    const originalTrustProxy = config.api.trustProxy;
    const originalAllowlist = process.env.ARCHESTRA_API_BASE_URL;
    config.api.trustProxy = true;
    process.env.ARCHESTRA_API_BASE_URL = "https://gateway.example.com";
    await app.close();
    app = await createAuthTestApp();

    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/oauth2/token",
        headers: {
          host: "localhost:9000",
          "x-forwarded-host": "gateway.example.com",
          "x-forwarded-proto": "https",
        },
        payload: {
          grant_type: "authorization_code",
          client_id: client.clientId,
          code: "auth-code",
          resource: `https://gateway.example.com/v1/mcp/${agent.id}`,
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        access_token: rawAccessToken,
        expires_in: 31_536_000,
      });
    } finally {
      config.api.trustProxy = originalTrustProxy;
      if (originalAllowlist === undefined) {
        delete process.env.ARCHESTRA_API_BASE_URL;
      } else {
        process.env.ARCHESTRA_API_BASE_URL = originalAllowlist;
      }
    }
  });

  test("applies OAuth token lifetime when resource uses the gateway slug", async ({
    makeAgent,
    makeOAuthAccessToken,
    makeOAuthClient,
    makeOrganization,
    makeUser,
  }) => {
    const user = await makeUser();
    const organization = await makeOrganization();
    await OrganizationModel.patch(organization.id, {
      oauthAccessTokenLifetimeSeconds: 300,
    });
    const agent = await makeAgent({
      agentType: "mcp_gateway",
      name: "Default MCP Gateway",
      organizationId: organization.id,
    });
    const client = await makeOAuthClient({ userId: user.id });
    const rawAccessToken = "cursor-oauth-access-token";
    const tokenHash = createHash("sha256")
      .update(rawAccessToken)
      .digest("base64url");
    await makeOAuthAccessToken(client.clientId, user.id, {
      token: tokenHash,
      expiresAt: new Date("2026-01-01T01:00:00.000Z"),
    });
    const issuedAtSeconds = 1_767_225_600;
    vi.mocked(betterAuth.handler).mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: rawAccessToken,
          token_type: "Bearer",
          expires_in: 3_600,
          expires_at: issuedAtSeconds + 3_600,
          scope: "mcp",
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
          },
        },
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/token",
      headers: {
        host: "localhost:9000",
      },
      payload: {
        grant_type: "authorization_code",
        client_id: client.clientId,
        code: "auth-code",
        resource: `http://localhost:9000/v1/mcp/${agent.slug}`,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      access_token: rawAccessToken,
      expires_in: 300,
      expires_at: issuedAtSeconds + 300,
    });

    const storedToken = await OAuthAccessTokenModel.getByTokenHash(tokenHash);
    expect(storedToken?.expiresAt).toEqual(
      new Date((issuedAtSeconds + 300) * 1000),
    );
  });

  test("adds the configured Google hosted domain hint to SSO sign-in URLs", async ({
    makeIdentityProvider,
    makeOrganization,
    makeUser,
  }) => {
    const originalEnterpriseValue = config.enterpriseFeatures.core;
    Object.defineProperty(config.enterpriseFeatures, "core", {
      value: true,
      writable: true,
      configurable: true,
    });

    const organization = await makeOrganization();
    const admin = await makeUser();

    try {
      await makeIdentityProvider(organization.id, {
        userId: admin.id,
        providerId: IDENTITY_PROVIDER_ID.GOOGLE,
        issuer: "https://accounts.google.com",
        oidcConfig: {
          issuer: "https://accounts.google.com",
          pkce: true,
          clientId: "google-client-id",
          clientSecret: "google-client-secret",
          discoveryEndpoint:
            "https://accounts.google.com/.well-known/openid-configuration",
          authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
          tokenEndpoint: "https://oauth2.googleapis.com/token",
          jwksEndpoint: "https://www.googleapis.com/oauth2/v3/certs",
          userInfoEndpoint: "https://openidconnect.googleapis.com/v1/userinfo",
          hd: "example.com",
          mapping: { id: "sub", email: "email", name: "name" },
        },
      });

      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response(
          JSON.stringify({
            url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=google-client-id",
            redirect: true,
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              location:
                "https://accounts.google.com/o/oauth2/v2/auth?client_id=google-client-id",
            },
          },
        ),
      );

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/sso",
        payload: {
          providerId: IDENTITY_PROVIDER_ID.GOOGLE,
          callbackURL: "http://localhost:3000/",
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=google-client-id&hd=example.com",
        redirect: true,
      });
      expect(response.headers.location).toBe(
        "https://accounts.google.com/o/oauth2/v2/auth?client_id=google-client-id&hd=example.com",
      );
    } finally {
      Object.defineProperty(config.enterpriseFeatures, "core", {
        value: originalEnterpriseValue,
        writable: true,
        configurable: true,
      });
    }
  });

  test("explains that an expired OAuth consent request must be restarted", async () => {
    // Real better-auth: its signed-query check is the behavior under test.
    vi.mocked(betterAuth.handler).mockRestore();
    const expiredAtSeconds = Math.floor(Date.now() / 1000) - 60;
    const oauthQuery = new URLSearchParams({
      response_type: "code",
      client_id: "test-client",
      redirect_uri: "http://127.0.0.1:53280/callback",
      scope: "mcp",
      code_challenge: "z3m9itT_If5IIoYttJt26gisBUMM2ywTcv9eqqIZvFE",
      code_challenge_method: "S256",
      exp: String(expiredAtSeconds),
      ba_iat: String((expiredAtSeconds - 600) * 1000),
      sig: "Xh2WFq2Gyw6f7+noAqYrOse947K9QDXU20UwL8w8VNs=",
    }).toString();

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/consent",
      headers: { origin: config.frontendBaseUrl },
      payload: { accept: true, scope: "mcp", oauth_query: oauthQuery },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toBe(
      "This authorization request has expired. Go back to the application and connect again to start a new request.",
    );
  });

  describe("x-archestra-client-ip is never forwarded from client input", () => {
    // `resolveAuthClientIp` in better-auth.ts trusts only this single header,
    // so if any auth handler forwards a client-supplied value through to
    // better-auth, the audit IP can be spoofed. These tests make sure every
    // forwarding handler scrubs the header and re-injects Fastify's
    // `request.ip` instead.
    const SPOOFED = "1.2.3.4";

    function lastForwardedHeader(name: string): string | null {
      const calls = vi.mocked(betterAuth.handler).mock.calls;
      const last = calls[calls.length - 1]?.[0];
      if (!last) return null;
      return last.headers.get(name);
    }

    test("/api/auth/sign-in/sso strips spoofed x-archestra-client-ip", async () => {
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/sso",
        headers: { "x-archestra-client-ip": SPOOFED },
        payload: {
          providerId: "google",
          callbackURL: "http://localhost:3000/",
        },
      });
      expect(response.statusCode).toBe(200);

      const forwarded = lastForwardedHeader("x-archestra-client-ip");
      expect(forwarded).not.toBe(SPOOFED);
    });

    test("/api/auth/organization/remove-member strips spoofed x-archestra-client-ip", async () => {
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      await app.inject({
        method: "POST",
        url: "/api/auth/organization/remove-member",
        headers: { "x-archestra-client-ip": SPOOFED },
        payload: { memberIdOrEmail: "nobody@example.com", organizationId: "x" },
      });

      expect(lastForwardedHeader("x-archestra-client-ip")).not.toBe(SPOOFED);
    });

    test("/api/auth/* catch-all strips spoofed x-archestra-client-ip", async () => {
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: { "x-archestra-client-ip": SPOOFED },
        payload: { email: "a@b.c", password: "x" },
      });

      expect(lastForwardedHeader("x-archestra-client-ip")).not.toBe(SPOOFED);
    });

    test("/api/auth/oauth2/register strips spoofed x-archestra-client-ip", async () => {
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response(JSON.stringify({ client_id: "c" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      await app.inject({
        method: "POST",
        url: "/api/auth/oauth2/register",
        headers: { "x-archestra-client-ip": SPOOFED },
        payload: { client_name: "test" },
      });

      expect(lastForwardedHeader("x-archestra-client-ip")).not.toBe(SPOOFED);
    });

    test("/api/auth/oauth2/consent strips spoofed x-archestra-client-ip", async () => {
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response(JSON.stringify({ url: "http://example.com" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      await app.inject({
        method: "POST",
        url: "/api/auth/oauth2/consent",
        headers: { "x-archestra-client-ip": SPOOFED },
        payload: { accept: true, scope: "openid", oauth_query: "" },
      });

      expect(lastForwardedHeader("x-archestra-client-ip")).not.toBe(SPOOFED);
    });

    test("/api/auth/oauth2/authorize strips spoofed x-archestra-client-ip", async () => {
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response("ok", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      );

      await app.inject({
        method: "GET",
        url: "/api/auth/oauth2/authorize?client_id=test&response_type=code",
        headers: { "x-archestra-client-ip": SPOOFED },
      });

      expect(lastForwardedHeader("x-archestra-client-ip")).not.toBe(SPOOFED);
    });
  });

  describe("GET /api/auth/oauth2/authorize with a redirect_uri no client may register", () => {
    const authorize = (redirectUri: string) =>
      app.inject({
        method: "GET",
        url: `/api/auth/oauth2/authorize?${new URLSearchParams({
          client_id: "test",
          response_type: "code",
          redirect_uri: redirectUri,
          state: "s1",
        })}`,
      });

    test("shows the error page instead of asking the provider, which would redirect to that URI", async () => {
      vi.mocked(betterAuth.handler).mockClear();

      for (const redirectUri of [
        "javascript:alert(1)",
        "http://example.com/callback",
        "https://app.example.com/callback#token",
      ]) {
        const response = await authorize(redirectUri);

        expect(response.statusCode).toBe(302);
        const location = new URL(String(response.headers.location));
        expect(location.origin + location.pathname).toBe(
          `${config.frontendBaseUrl}/api/auth/error`,
        );
        expect(location.searchParams.get("error")).toBe("invalid_request");
        expect(location.searchParams.get("error_description")).toContain(
          "redirect_uri: ",
        );
      }
      expect(betterAuth.handler).not.toHaveBeenCalled();
    });

    test("still hands a usable redirect_uri to the provider", async () => {
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response(null, {
          status: 302,
          headers: { location: "http://localhost:3000/consent" },
        }),
      );

      const response = await authorize("http://127.0.0.1:53682/callback");

      expect(betterAuth.handler).toHaveBeenCalledTimes(1);
      expect(response.headers.location).toBe("http://localhost:3000/consent");
    });
  });

  describe("dynamic client registration toggle", () => {
    let dcrOriginal: boolean;

    beforeEach(() => {
      dcrOriginal = config.auth.dynamicClientRegistrationEnabled;
    });

    afterEach(() => {
      config.auth.dynamicClientRegistrationEnabled = dcrOriginal;
    });

    test("rejects dynamic client registration when DCR is disabled", async () => {
      config.auth.dynamicClientRegistrationEnabled = false;

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/oauth2/register",
        payload: {
          client_name: "Self Registered",
          redirect_uris: ["https://app.example.com/callback"],
        },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json().error).toBe("access_denied");
      // The request must never reach better-auth's registration handler.
      expect(vi.mocked(betterAuth.handler)).not.toHaveBeenCalled();
    });

    test("forwards dynamic client registration to better-auth when DCR is enabled", async () => {
      config.auth.dynamicClientRegistrationEnabled = true;
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response(JSON.stringify({ client_id: "mcp_dcr_generated" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      );

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/oauth2/register",
        payload: {
          client_name: "Self Registered",
          redirect_uris: ["https://app.example.com/callback"],
        },
      });

      expect(response.statusCode).toBe(201);
      expect(vi.mocked(betterAuth.handler)).toHaveBeenCalled();
    });
  });

  describe("offline_access scope for refresh-token DCR clients", () => {
    let dcrOriginal: boolean;

    beforeEach(() => {
      dcrOriginal = config.auth.dynamicClientRegistrationEnabled;
      config.auth.dynamicClientRegistrationEnabled = true;
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response(JSON.stringify({ client_id: "c" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      );
    });

    afterEach(() => {
      config.auth.dynamicClientRegistrationEnabled = dcrOriginal;
    });

    async function lastForwardedBody(): Promise<Record<string, unknown>> {
      const calls = vi.mocked(betterAuth.handler).mock.calls;
      const last = calls[calls.length - 1]?.[0];
      return last ? await last.clone().json() : {};
    }

    test("adds offline_access when the client requests the refresh_token grant", async () => {
      await app.inject({
        method: "POST",
        url: "/api/auth/oauth2/register",
        payload: {
          client_name: "Claude Desktop",
          grant_types: ["authorization_code", "refresh_token"],
          scope: "mcp",
        },
      });

      expect((await lastForwardedBody()).scope).toBe("mcp offline_access");
    });

    test("does not add offline_access without the refresh_token grant", async () => {
      await app.inject({
        method: "POST",
        url: "/api/auth/oauth2/register",
        payload: {
          client_name: "No Refresh",
          grant_types: ["authorization_code"],
          scope: "mcp",
        },
      });

      expect((await lastForwardedBody()).scope).toBe("mcp");
    });

    test("does not duplicate offline_access when already requested", async () => {
      await app.inject({
        method: "POST",
        url: "/api/auth/oauth2/register",
        payload: {
          client_name: "Already Offline",
          grant_types: ["authorization_code", "refresh_token"],
          scope: "mcp offline_access",
        },
      });

      expect((await lastForwardedBody()).scope).toBe("mcp offline_access");
    });
  });

  describe("offline_access reconciliation at authorize", () => {
    let dcrOriginal: boolean;

    beforeEach(() => {
      dcrOriginal = config.auth.dynamicClientRegistrationEnabled;
      config.auth.dynamicClientRegistrationEnabled = true;
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1:5000/callback?code=x" },
        }),
      );
    });

    afterEach(() => {
      config.auth.dynamicClientRegistrationEnabled = dcrOriginal;
    });

    function lastForwardedUrl(): string | null {
      const calls = vi.mocked(betterAuth.handler).mock.calls;
      const last = calls[calls.length - 1]?.[0];
      return last ? last.url : null;
    }

    function authorizeUrl(clientId: string, scope: string): string {
      const params = new URLSearchParams({
        client_id: clientId,
        response_type: "code",
        scope,
        redirect_uri: "http://127.0.0.1:5000/callback",
      });
      return `/api/auth/oauth2/authorize?${params.toString()}`;
    }

    test("persists offline_access for a refresh-capable client that requests it but registered only mcp", async ({
      makeOAuthClient,
    }) => {
      const client = await makeOAuthClient({
        clientId: "mcp_cached_client",
        scopes: ["mcp"],
        grantTypes: ["authorization_code", "refresh_token"],
      });

      await app.inject({
        method: "GET",
        url: authorizeUrl(client.clientId, "mcp offline_access"),
      });

      // Self-healed: the client now carries offline_access, so the provider's
      // scope check (against stored scopes) passes on this same request.
      const found = await OAuthClientModel.findByClientId(client.clientId);
      expect(found?.scopes).toEqual(["mcp", "offline_access"]);
      // The request is forwarded with offline_access intact.
      expect(lastForwardedUrl()).toContain("offline_access");
    });

    test("injects offline_access when a registered client omits it from the request", async ({
      makeOAuthClient,
    }) => {
      const client = await makeOAuthClient({
        clientId: "mcp_registered_offline",
        scopes: ["mcp", "offline_access"],
        grantTypes: ["authorization_code", "refresh_token"],
      });

      await app.inject({
        method: "GET",
        url: authorizeUrl(client.clientId, "mcp"),
      });

      expect(lastForwardedUrl()).toContain("offline_access");
    });
  });

  describe("Origin header for native (Origin-less) OAuth clients", () => {
    // Native MCP clients (e.g. Claude Desktop) call the OAuth endpoints
    // server-to-server with no Origin header. Better Auth rejects such requests
    // with MISSING_OR_NULL_ORIGIN before consulting trustedOrigins, so the
    // forwarding handlers must inject the configured frontend origin. Browsers
    // always send an Origin on cross-origin POSTs, so a present Origin must be
    // preserved unchanged.
    function lastForwardedOrigin(): string | null {
      const calls = vi.mocked(betterAuth.handler).mock.calls;
      const last = calls[calls.length - 1]?.[0];
      return last ? last.headers.get("origin") : null;
    }

    test("injects frontend origin for DCR when the client sends none", async () => {
      config.auth.dynamicClientRegistrationEnabled = true;
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response(JSON.stringify({ client_id: "c" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      );

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/oauth2/register",
        payload: { client_name: "Claude Desktop" },
      });

      expect(response.statusCode).toBe(201);
      expect(lastForwardedOrigin()).toBe(config.frontendBaseUrl);
    });

    test("preserves a client-supplied Origin on the token endpoint", async () => {
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      await app.inject({
        method: "POST",
        url: "/api/auth/oauth2/token",
        headers: { origin: "https://app.example.com" },
        payload: {
          grant_type: "authorization_code",
          client_id: "mcp_some_client",
          code: "auth-code",
        },
      });

      expect(lastForwardedOrigin()).toBe("https://app.example.com");
    });

    test("does not inject an origin for non-public-OAuth routes", async () => {
      // The carve-out is scoped to the public OAuth endpoints. Credentialed
      // browser routes (sign-in, consent, etc.) keep Better Auth's origin-based
      // CSRF protection, so a missing Origin must be forwarded as missing — never
      // back-filled with the frontend origin.
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        payload: { email: "user@example.com", password: "password" },
      });

      expect(lastForwardedOrigin()).toBeNull();
    });
  });

  /**
   * better-auth's router (better-call) answers with a *bodyless* `Response`
   * whenever it cannot dispatch a request — an unknown path, a path that only
   * exists under another method, a trailing-slash or double-slash mismatch —
   * and whenever it turns an unhandled error into a 500.
   *
   * Relaying that through `reply.send(null)` does not forward "no body":
   * Fastify serializes the JSON literal `null`, a four-byte `application/json`
   * body. It is valid JSON but not an object, so an OAuth client decoding a
   * token response reports a type error against its own schema instead of the
   * HTTP failure that actually happened — the Codex CLI aborts an MCP gateway
   * login with `invalid type: null, expected struct StandardTokenResponse at
   * line 1 column 4`, naming neither the status nor the cause.
   */
  describe("bodyless better-auth responses", () => {
    test("the token endpoint never answers with the JSON literal `null`", async () => {
      // Exactly what better-call returns when no route matches the request.
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response(null, { status: 404, statusText: "Not Found" }),
      );

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/oauth2/token",
        payload: {
          grant_type: "authorization_code",
          client_id: "some-client",
          code: "auth-code",
          code_verifier: "a-code-verifier",
        },
      });

      // The regression itself: a 4-byte `null` body is what breaks the client.
      expect(response.body).not.toBe("null");
      expect(response.rawPayload).toHaveLength(response.body.length);

      // RFC 6749 §5.2 — a token-endpoint failure is a JSON *object*.
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ error: "invalid_request" });
      expect(response.headers["cache-control"]).toBe("no-store");
    });

    test("an unhandled better-auth error becomes an OAuth server_error", async () => {
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response(null, {
          status: 500,
          statusText: "Internal Server Error",
        }),
      );

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/oauth2/token",
        payload: {
          grant_type: "authorization_code",
          client_id: "some-client",
          code: "auth-code",
          code_verifier: "a-code-verifier",
        },
      });

      expect(response.body).not.toBe("null");
      expect(response.statusCode).toBe(500);
      expect(response.json()).toMatchObject({ error: "server_error" });
    });

    test("a bodyless response is never reported as success", async () => {
      // A token endpoint must not claim success without a token, so a bodyless
      // 2xx is surfaced as a server error rather than relayed as one.
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response(null, { status: 200 }),
      );

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/oauth2/token",
        payload: {
          grant_type: "authorization_code",
          client_id: "some-client",
          code: "auth-code",
          code_verifier: "a-code-verifier",
        },
      });

      expect(response.body).not.toBe("null");
      expect(response.statusCode).toBe(500);
      expect(response.json()).toMatchObject({ error: "server_error" });
    });

    test("the /api/auth catch-all forwards no body as no body", async () => {
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response(null, { status: 404, statusText: "Not Found" }),
      );

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/definitely-not-a-route",
        payload: {},
      });

      expect(response.statusCode).toBe(404);
      expect(response.body).not.toBe("null");
      expect(response.body).toBe("");
    });

    test("a bodyless response does not claim to carry JSON", async () => {
      // better-call turns an `APIError` thrown without a body — better-auth's
      // admin plugin and authorization middleware both do this — into a
      // bodyless response that still declares `content-type: application/json`.
      // Relaying that header with an empty body hands the client a response
      // that contradicts itself, so `.json()` throws a parse error.
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response(null, {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
      );

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/admin/has-permission",
        payload: {},
      });

      expect(response.statusCode).toBe(401);
      expect(response.body).toBe("");
      expect(response.headers["content-type"]).toBeUndefined();
    });

    test("a real better-auth body is still relayed verbatim", async () => {
      const tokenError = JSON.stringify({
        error: "invalid_grant",
        error_description: "invalid code",
      });
      vi.mocked(betterAuth.handler).mockResolvedValue(
        new Response(tokenError, {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
      );

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/oauth2/token",
        payload: {
          grant_type: "authorization_code",
          client_id: "some-client",
          code: "auth-code",
          code_verifier: "a-code-verifier",
        },
      });

      expect(response.statusCode).toBe(401);
      expect(response.body).toBe(tokenError);
    });
  });
});

async function createAuthTestApp(): Promise<FastifyInstanceWithZod> {
  const app = createFastifyInstance();
  const { default: authRoutes } = await import("./auth");
  await app.register(authRoutes);
  return app;
}

describe("bindAppConnectorTokenAudience", () => {
  const ORIGIN = "http://localhost:9000";
  const APP_A = "11111111-1111-4111-8111-111111111111";
  const APP_B = "22222222-2222-4222-8222-222222222222";
  const connA = `${ORIGIN}/api/mcp/app/${APP_A}`;
  const connB = `${ORIGIN}/api/mcp/app/${APP_B}`;
  const refA = appConnectorAudienceRef(
    buildConnectorResourceUri(ORIGIN, APP_A) as string,
  );
  const sha256 = (v: string) =>
    createHash("sha256").update(v).digest("base64url");

  test("authorization_code grant stamps the consented connector audience", async ({
    makeUser,
    makeOAuthClient,
    makeOAuthAccessToken,
  }) => {
    const user = await makeUser();
    const client = await makeOAuthClient({ userId: user.id });
    const rawToken = `tok-${crypto.randomUUID()}`;
    await makeOAuthAccessToken(client.clientId, user.id, {
      token: sha256(rawToken),
      referenceId: null,
    });
    const { bindAppConnectorTokenAudience } = await import("./auth");
    const result = await bindAppConnectorTokenAudience({
      resource: connA,
      responseBody: JSON.stringify({ access_token: rawToken }),
      grantType: "authorization_code",
      tokenEndpointOrigin: ORIGIN,
    });
    expect(result.status).toBe("ok");
    const row = await OAuthAccessTokenModel.getByTokenHash(sha256(rawToken));
    expect(row?.referenceId).toBe(refA);
  });

  test("a grant with no connector resource leaves the token unbound", async ({
    makeUser,
    makeOAuthClient,
    makeOAuthAccessToken,
  }) => {
    const user = await makeUser();
    const client = await makeOAuthClient({ userId: user.id });
    const rawToken = `tok-${crypto.randomUUID()}`;
    await makeOAuthAccessToken(client.clientId, user.id, {
      token: sha256(rawToken),
      referenceId: null,
    });
    const { bindAppConnectorTokenAudience } = await import("./auth");
    const result = await bindAppConnectorTokenAudience({
      resource: undefined,
      responseBody: JSON.stringify({ access_token: rawToken }),
      grantType: "authorization_code",
      tokenEndpointOrigin: ORIGIN,
    });
    expect(result.status).toBe("skip");
    const row = await OAuthAccessTokenModel.getByTokenHash(sha256(rawToken));
    expect(row?.referenceId).toBeNull();
  });

  test("a connector-targeted resource on an untrusted origin fails closed (not an unbound token)", async ({
    makeUser,
    makeOAuthClient,
    makeOAuthAccessToken,
  }) => {
    const user = await makeUser();
    const client = await makeOAuthClient({ userId: user.id });
    const rawToken = `tok-${crypto.randomUUID()}`;
    await makeOAuthAccessToken(client.clientId, user.id, {
      token: sha256(rawToken),
      referenceId: null,
    });
    const { bindAppConnectorTokenAudience } = await import("./auth");
    const result = await bindAppConnectorTokenAudience({
      // Connector-shaped, but the origin is not one this server serves — must
      // not fall through to an unbound mcp token.
      resource: `https://evil.example.com/api/mcp/app/${APP_A}`,
      responseBody: JSON.stringify({ access_token: rawToken }),
      grantType: "authorization_code",
      tokenEndpointOrigin: ORIGIN,
    });
    expect(result.status).toBe("error");
    const row = await OAuthAccessTokenModel.getByTokenHash(sha256(rawToken));
    expect(row?.referenceId).toBeNull();
  });

  test("refresh honors the inherited binding for the same resource and when omitted", async ({
    makeUser,
    makeOAuthClient,
    makeOAuthAccessToken,
  }) => {
    const user = await makeUser();
    const { bindAppConnectorTokenAudience } = await import("./auth");
    for (const resource of [connA, undefined]) {
      const client = await makeOAuthClient({ userId: user.id });
      const rawToken = `tok-${crypto.randomUUID()}`;
      // better-auth carries the audience onto the refreshed token.
      await makeOAuthAccessToken(client.clientId, user.id, {
        token: sha256(rawToken),
        referenceId: refA,
      });
      const result = await bindAppConnectorTokenAudience({
        resource,
        responseBody: JSON.stringify({ access_token: rawToken }),
        grantType: "refresh_token",
        tokenEndpointOrigin: ORIGIN,
      });
      expect(result.status).toBe("ok");
    }
  });

  // A refresh cannot re-target: better-auth ignores the requested `resource` and
  // inherits the original audience, and it has already rotated (revoked the old
  // refresh token) by the time we run — so erroring on a mismatch would strand a
  // working session for no gain. Honor the inherited binding instead.
  test("refresh honors the inherited binding and never strands on a mismatched resource", async ({
    makeUser,
    makeOAuthClient,
    makeOAuthAccessToken,
  }) => {
    const user = await makeUser();
    const { bindAppConnectorTokenAudience } = await import("./auth");
    const mismatches: unknown[] = [
      connB, // a different connector
      [connB, connA], // a repeated connector array (refresh ignores `resource`)
      `https://evil.example.com/api/mcp/app/${APP_A}`, // an untrusted origin
    ];
    for (const resource of mismatches) {
      const client = await makeOAuthClient({ userId: user.id });
      const rawToken = `tok-${crypto.randomUUID()}`;
      await makeOAuthAccessToken(client.clientId, user.id, {
        token: sha256(rawToken),
        referenceId: refA,
      });
      const result = await bindAppConnectorTokenAudience({
        resource,
        responseBody: JSON.stringify({ access_token: rawToken }),
        grantType: "refresh_token",
        tokenEndpointOrigin: ORIGIN,
      });
      expect(result.status).toBe("ok");
      // The rotated token stays bound to the ORIGINAL connector; the requested
      // resource is ignored (connector B would still reject this token).
      const row = await OAuthAccessTokenModel.getByTokenHash(sha256(rawToken));
      expect(row?.referenceId).toBe(refA);
    }
  });

  test("refresh of an originally-unbound token does not acquire a connector", async ({
    makeUser,
    makeOAuthClient,
    makeOAuthAccessToken,
  }) => {
    const user = await makeUser();
    const client = await makeOAuthClient({ userId: user.id });
    const rawToken = `tok-${crypto.randomUUID()}`;
    // The original grant never bound a connector, so a refresh that names one
    // cannot acquire it — the token stays unbound (and the connector rejects it).
    await makeOAuthAccessToken(client.clientId, user.id, {
      token: sha256(rawToken),
      referenceId: null,
    });
    const { bindAppConnectorTokenAudience } = await import("./auth");
    const result = await bindAppConnectorTokenAudience({
      resource: connA,
      responseBody: JSON.stringify({ access_token: rawToken }),
      grantType: "refresh_token",
      tokenEndpointOrigin: ORIGIN,
    });
    expect(result.status).toBe("skip");
    const row = await OAuthAccessTokenModel.getByTokenHash(sha256(rawToken));
    expect(row?.referenceId).toBeNull();
  });

  test("refresh stamps the inherited binding when the access token came back unbound", async ({
    makeUser,
    makeOAuthClient,
    makeOAuthAccessToken,
    makeOAuthRefreshToken,
  }) => {
    const user = await makeUser();
    const client = await makeOAuthClient({ userId: user.id });
    // The refresh token carries the original grant's connector audience, but the
    // refreshed access token came back unbound — the binding must be recovered
    // from the refresh token and stamped onto the access token.
    const refresh = await makeOAuthRefreshToken(client.clientId, user.id);
    await db
      .update(schema.oauthRefreshTokensTable)
      .set({ referenceId: refA })
      .where(eq(schema.oauthRefreshTokensTable.id, refresh.id));
    const rawToken = `tok-${crypto.randomUUID()}`;
    await makeOAuthAccessToken(client.clientId, user.id, {
      token: sha256(rawToken),
      referenceId: null,
      refreshId: refresh.id,
    });
    const { bindAppConnectorTokenAudience } = await import("./auth");
    const result = await bindAppConnectorTokenAudience({
      resource: undefined,
      responseBody: JSON.stringify({ access_token: rawToken }),
      grantType: "refresh_token",
      tokenEndpointOrigin: ORIGIN,
    });
    expect(result.status).toBe("ok");
    const row = await OAuthAccessTokenModel.getByTokenHash(sha256(rawToken));
    expect(row?.referenceId).toBe(refA);
  });

  // RFC 8707 permits repeated `resource` params (a JS array). A connector token
  // binds to exactly one audience, so a connector named among repeated resources
  // can't be honored on the initial grant — fail closed rather than mint an
  // unbound token. Only the authorization_code path applies these checks.
  test("authorization_code fails closed for a resource array naming a connector", async ({
    makeUser,
    makeOAuthClient,
    makeOAuthAccessToken,
  }) => {
    const user = await makeUser();
    const { bindAppConnectorTokenAudience } = await import("./auth");
    const arrays: unknown[] = [
      [connA, connB], // two distinct connectors
      [connA, connA], // the same connector twice
      [connA, `${ORIGIN}/v1/mcp/some-agent`], // connector mixed with a gateway resource
    ];
    for (const resource of arrays) {
      const client = await makeOAuthClient({ userId: user.id });
      const rawToken = `tok-${crypto.randomUUID()}`;
      await makeOAuthAccessToken(client.clientId, user.id, {
        token: sha256(rawToken),
        referenceId: null,
      });
      const result = await bindAppConnectorTokenAudience({
        resource,
        responseBody: JSON.stringify({ access_token: rawToken }),
        grantType: "authorization_code",
        tokenEndpointOrigin: ORIGIN,
      });
      expect(result.status).toBe("error");
      const row = await OAuthAccessTokenModel.getByTokenHash(sha256(rawToken));
      expect(row?.referenceId).toBeNull();
    }
  });

  test("authorization_code with only non-connector resources leaves the token unbound", async ({
    makeUser,
    makeOAuthClient,
    makeOAuthAccessToken,
  }) => {
    const user = await makeUser();
    const client = await makeOAuthClient({ userId: user.id });
    const rawToken = `tok-${crypto.randomUUID()}`;
    await makeOAuthAccessToken(client.clientId, user.id, {
      token: sha256(rawToken),
      referenceId: null,
    });
    const { bindAppConnectorTokenAudience } = await import("./auth");
    const result = await bindAppConnectorTokenAudience({
      // No connector among them — not our concern, so it binds elsewhere or not
      // at all (here: not at all).
      resource: [`${ORIGIN}/v1/mcp/agent-a`, `${ORIGIN}/v1/mcp/agent-b`],
      responseBody: JSON.stringify({ access_token: rawToken }),
      grantType: "authorization_code",
      tokenEndpointOrigin: ORIGIN,
    });
    expect(result.status).toBe("skip");
    const row = await OAuthAccessTokenModel.getByTokenHash(sha256(rawToken));
    expect(row?.referenceId).toBeNull();
  });
});

describe("getOAuthAccessTokenLifetimeSeconds — shareable-App connector tokens", () => {
  const ORIGIN = "http://localhost:9000";
  const APP_ORG_LIFETIME = 1111;
  const FIRST_MEMBERSHIP_LIFETIME = 600;

  const setOrgLifetime = (organizationId: string, seconds: number) =>
    db
      .update(schema.organizationsTable)
      .set({ oauthAccessTokenLifetimeSeconds: seconds })
      .where(eq(schema.organizationsTable.id, organizationId));

  test("a connector token uses the app's org lifetime, not the viewer's first membership", async ({
    makeUser,
    makeOrganization,
    makeMember,
    makeApp,
  }) => {
    const user = await makeUser();
    // The viewer's only (→ first) membership is a different org with its own
    // lifetime — the bug returned this for connector tokens.
    const firstOrg = await makeOrganization();
    await setOrgLifetime(firstOrg.id, FIRST_MEMBERSHIP_LIFETIME);
    await makeMember(user.id, firstOrg.id);
    // The app lives in an org the viewer is not a member of.
    const appOrg = await makeOrganization();
    await setOrgLifetime(appOrg.id, APP_ORG_LIFETIME);
    const app = await makeApp({ organizationId: appOrg.id });
    const connectorUri = buildConnectorResourceUri(ORIGIN, app.id) as string;

    const { getOAuthAccessTokenLifetimeSeconds } = await import("./auth");

    // authorization_code: the connector is named by the requested `resource`.
    await expect(
      getOAuthAccessTokenLifetimeSeconds({
        resource: connectorUri,
        referenceId: null,
        tokenEndpointOrigin: ORIGIN,
        userId: user.id,
      }),
    ).resolves.toBe(APP_ORG_LIFETIME);

    // refresh: better-auth inherits the audience ref onto the token, so `resource`
    // is absent but the binding identifies the connector.
    await expect(
      getOAuthAccessTokenLifetimeSeconds({
        resource: undefined,
        referenceId: appConnectorAudienceRef(connectorUri),
        tokenEndpointOrigin: ORIGIN,
        userId: user.id,
      }),
    ).resolves.toBe(APP_ORG_LIFETIME);

    // A non-connector request still falls back to the viewer's first membership,
    // proving the connector branch is what redirects to the app's org above.
    await expect(
      getOAuthAccessTokenLifetimeSeconds({
        resource: undefined,
        referenceId: null,
        tokenEndpointOrigin: ORIGIN,
        userId: user.id,
      }),
    ).resolves.toBe(FIRST_MEMBERSHIP_LIFETIME);
  });

  test("a connector resource on an untrusted origin does not resolve an app org", async ({
    makeUser,
    makeOrganization,
    makeMember,
    makeApp,
  }) => {
    const user = await makeUser();
    const firstOrg = await makeOrganization();
    await setOrgLifetime(firstOrg.id, FIRST_MEMBERSHIP_LIFETIME);
    await makeMember(user.id, firstOrg.id);
    const appOrg = await makeOrganization();
    await setOrgLifetime(appOrg.id, APP_ORG_LIFETIME);
    const app = await makeApp({ organizationId: appOrg.id });

    const { getOAuthAccessTokenLifetimeSeconds } = await import("./auth");
    // Same app id, but an origin this server does not serve — must not bind to the
    // app's org; falls back to the viewer's first membership.
    await expect(
      getOAuthAccessTokenLifetimeSeconds({
        resource: `https://evil.example.com/api/mcp/app/${app.id}`,
        referenceId: null,
        tokenEndpointOrigin: ORIGIN,
        userId: user.id,
      }),
    ).resolves.toBe(FIRST_MEMBERSHIP_LIFETIME);
  });

  test("on refresh the lifetime follows the inherited binding, not a re-sent resource", async ({
    makeUser,
    makeOrganization,
    makeMember,
    makeApp,
  }) => {
    const user = await makeUser();
    const firstOrg = await makeOrganization();
    await setOrgLifetime(firstOrg.id, FIRST_MEMBERSHIP_LIFETIME);
    await makeMember(user.id, firstOrg.id);
    // The token is bound (inherited) to appA's connector; the client re-sends a
    // different connector (appB) on refresh. better-auth ignores the re-sent
    // resource, so the lifetime must come from appA's org, not appB's.
    const orgA = await makeOrganization();
    await setOrgLifetime(orgA.id, APP_ORG_LIFETIME);
    const appA = await makeApp({ organizationId: orgA.id });
    const orgB = await makeOrganization();
    await setOrgLifetime(orgB.id, APP_ORG_LIFETIME + 222);
    const appB = await makeApp({ organizationId: orgB.id });

    const { getOAuthAccessTokenLifetimeSeconds } = await import("./auth");
    await expect(
      getOAuthAccessTokenLifetimeSeconds({
        resource: buildConnectorResourceUri(ORIGIN, appB.id) as string,
        referenceId: appConnectorAudienceRef(
          buildConnectorResourceUri(ORIGIN, appA.id) as string,
        ),
        tokenEndpointOrigin: ORIGIN,
        userId: user.id,
      }),
    ).resolves.toBe(APP_ORG_LIFETIME);
  });
});
