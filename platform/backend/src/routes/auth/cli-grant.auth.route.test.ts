import {
  ARCHESTRA_CLI_OAUTH_CLIENT_ID,
  CONNECT_OAUTH_SCOPE,
  LLM_PROXY_OAUTH_SCOPE,
  MCP_GATEWAY_OAUTH_SCOPE,
  OAUTH_GRANT_TYPE,
  OAUTH_TOKEN_TYPE,
} from "@archestra/shared";
import fastifyFormbody from "@fastify/formbody";
import config from "@/config";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import ConnectionSetupModel from "@/models/connection-setup";
import OAuthAccessTokenModel from "@/models/oauth-access-token";
import OAuthClientModel from "@/models/oauth-client";
import { issueArchestraCliGrantForSetups } from "@/services/archestra-cli-grant";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { validateOAuthToken } from "../mcp-gateway/utils";
import {
  validateLlmOAuthAccessToken,
  validateLlmProxyIdentityToken,
} from "../proxy/llm-proxy-auth";

setupTestCacheManager();

describe("Archestra CLI OAuth grants", () => {
  let app: FastifyInstanceWithZod;

  beforeEach(async () => {
    app = createFastifyInstance();
    await app.register(fastifyFormbody);
    const { default: authRoutes } = await import("../auth");
    await app.register(authRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  test("issues single-audience tokens and refuses other audiences and clients", async ({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, organization.id, { role: "admin" });
    const gatewayA = await makeAgent({
      organizationId: organization.id,
      agentType: "mcp_gateway",
      access: "org",
    });
    const gatewayB = await makeAgent({
      organizationId: organization.id,
      agentType: "mcp_gateway",
      access: "org",
    });
    const grant = await makeGrant({
      organizationId: organization.id,
      userId: user.id,
    });

    const mcp = await exchange({
      subjectToken: grant.access_token,
      scope: MCP_GATEWAY_OAUTH_SCOPE,
      resource: gatewayResource(gatewayA.id),
    });
    expect(mcp.statusCode, mcp.body).toBe(200);
    expect(mcp.json()).toMatchObject({
      token_type: "Bearer",
      issued_token_type: OAUTH_TOKEN_TYPE.AccessToken,
      expires_in: 900,
      scope: "mcp",
    });
    const mcpToken = mcp.json().access_token;
    expect(
      (
        await OAuthAccessTokenModel.getByTokenHash(
          OAuthAccessTokenModel.hashTokenForLookup(mcpToken),
        )
      )?.referenceId,
    ).toBe(`mcp-resource:${gatewayA.id}`);
    expect(await validateOAuthToken(gatewayA.id, mcpToken)).not.toBeNull();
    expect(await validateOAuthToken(gatewayB.id, mcpToken)).toBeNull();
    await expect(
      validateLlmProxyIdentityToken({
        tokenValue: mcpToken,
        expectedProvider: "anthropic",
        agent: gatewayA,
      }),
    ).rejects.toMatchObject({ statusCode: 401 });

    const llm = await exchange({
      subjectToken: grant.access_token,
      scope: LLM_PROXY_OAUTH_SCOPE,
    });
    expect(llm.statusCode, llm.body).toBe(200);
    expect(llm.json()).toMatchObject({ expires_in: 900, scope: "llm:proxy" });
    const llmToken = llm.json().access_token;
    await expect(
      validateLlmProxyIdentityToken({
        tokenValue: llmToken,
        expectedProvider: "anthropic",
        agent: gatewayA,
      }),
    ).resolves.toMatchObject({ userId: user.id, authMethod: "oauth_user" });
    expect(await validateOAuthToken(gatewayA.id, llmToken)).toBeNull();

    await expect(
      validateLlmOAuthAccessToken({
        tokenValue: grant.access_token,
        expectedProvider: "anthropic",
        agent: gatewayA,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(
      await validateOAuthToken(gatewayA.id, grant.access_token),
    ).toBeNull();

    const multipleScopes = await exchange({
      subjectToken: grant.access_token,
      scope: "mcp llm:proxy",
      resource: gatewayResource(gatewayA.id),
    });
    expect(multipleScopes.statusCode).toBe(400);
    expect(multipleScopes.json().error).toBe("invalid_scope");

    const thirdParty = await exchange({
      clientId: "third-party-client",
      subjectToken: grant.access_token,
      scope: MCP_GATEWAY_OAUTH_SCOPE,
      resource: gatewayResource(gatewayA.id),
    });
    expect(thirdParty.statusCode).toBe(401);
    expect(thirdParty.json().error).toBe("invalid_client");
  });

  test("keeps derived tokens alive through rotation and revokes the whole family", async ({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, organization.id, { role: "admin" });
    const gateway = await makeAgent({
      organizationId: organization.id,
      agentType: "mcp_gateway",
      access: "org",
    });
    const grant = await makeGrant({
      organizationId: organization.id,
      userId: user.id,
    });
    const mcpToken = (
      await exchange({
        subjectToken: grant.access_token,
        scope: MCP_GATEWAY_OAUTH_SCOPE,
        resource: gatewayResource(gateway.id),
      })
    ).json().access_token;
    const llmToken = (
      await exchange({
        subjectToken: grant.access_token,
        scope: LLM_PROXY_OAUTH_SCOPE,
      })
    ).json().access_token;

    const refreshed = await token({
      grant_type: "refresh_token",
      client_id: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      refresh_token: grant.refresh_token,
    });
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    expect(refreshed.json()).toMatchObject({ expires_in: 900 });
    expect(refreshed.json().refresh_token).not.toBe(grant.refresh_token);

    expect(await validateOAuthToken(gateway.id, mcpToken)).not.toBeNull();
    await expect(
      validateLlmProxyIdentityToken({
        tokenValue: llmToken,
        expectedProvider: "anthropic",
        agent: gateway,
      }),
    ).resolves.toMatchObject({ userId: user.id });

    const oldSubject = await exchange({
      subjectToken: grant.access_token,
      scope: MCP_GATEWAY_OAUTH_SCOPE,
      resource: gatewayResource(gateway.id),
    });
    expect(oldSubject.statusCode).toBe(400);
    expect(oldSubject.json().error).toBe("invalid_grant");
    const newSubject = await exchange({
      subjectToken: refreshed.json().access_token,
      scope: MCP_GATEWAY_OAUTH_SCOPE,
      resource: gatewayResource(gateway.id),
    });
    expect(newSubject.statusCode, newSubject.body).toBe(200);

    const revoked = await token({
      url: "/api/auth/oauth2/revoke",
      token: refreshed.json().refresh_token,
      token_type_hint: "refresh_token",
      client_id: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(await validateOAuthToken(gateway.id, mcpToken)).toBeNull();
    await expect(
      validateLlmProxyIdentityToken({
        tokenValue: llmToken,
        expectedProvider: "anthropic",
        agent: gateway,
      }),
    ).resolves.toBeNull();
    expect(
      await OAuthAccessTokenModel.getByTokenHash(
        OAuthAccessTokenModel.hashTokenForLookup(mcpToken),
      ),
    ).toBeUndefined();

    const afterRevoke = await token({
      grant_type: "refresh_token",
      client_id: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      refresh_token: refreshed.json().refresh_token,
    });
    expect(afterRevoke.statusCode).toBe(400);
  });

  test("refuses the connect scope at dynamic client registration", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/register",
      payload: {
        client_name: "Third-party client",
        redirect_uris: ["http://localhost:53682/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: `mcp ${CONNECT_OAUTH_SCOPE}`,
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe("invalid_scope");
  });

  test("refuses connect for a pre-registered third-party client", async ({
    makeOAuthClient,
  }) => {
    const client = await makeOAuthClient({ scopes: ["mcp", "connect"] });
    const response = await app.inject({
      method: "GET",
      url: `/api/auth/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: client.clientId,
        redirect_uri: "http://localhost:8005/callback",
        scope: "mcp connect",
      })}`,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe("invalid_scope");
  });

  test("does not give connect to a registration that omits scope", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/register",
      payload: {
        client_name: "Third-party client",
        redirect_uris: ["http://localhost:53682/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
    });
    expect(response.statusCode, response.body).toBe(201);
    const client = await OAuthClientModel.findByClientId(
      response.json().client_id,
    );
    expect(client?.scopes).toContain("mcp");
    expect(client?.scopes).not.toContain("connect");
  });

  async function makeGrant(params: { organizationId: string; userId: string }) {
    const { setup } = await ConnectionSetupModel.create({
      organizationId: params.organizationId,
      userId: params.userId,
      clientId: "claude-code",
      platform: "linux",
      baseUrl: "http://localhost:3000/v1",
      expiresAt: new Date(Date.now() + 600_000),
    });
    return issueArchestraCliGrantForSetups([setup]);
  }

  async function exchange(params: {
    clientId?: string;
    subjectToken: string;
    scope: string;
    resource?: string;
  }) {
    return token({
      grant_type: OAUTH_GRANT_TYPE.TokenExchange,
      client_id: params.clientId ?? ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      subject_token: params.subjectToken,
      subject_token_type: OAUTH_TOKEN_TYPE.AccessToken,
      scope: params.scope,
      ...(params.resource ? { resource: params.resource } : {}),
    });
  }

  async function token(params: Record<string, string> & { url?: string }) {
    const { url = "/api/auth/oauth2/token", ...body } = params;
    return app.inject({
      method: "POST",
      url,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams(body).toString(),
    });
  }
});

function gatewayResource(profileId: string): string {
  return `${new URL(config.frontendBaseUrl).origin}/v1/mcp/${profileId}`;
}
