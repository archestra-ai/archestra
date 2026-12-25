import {
  ARCHESTRA_CLI_OAUTH_CLIENT_ID,
  CONNECT_OAUTH_SCOPE,
  LLM_PROXY_OAUTH_SCOPE,
  MCP_GATEWAY_OAUTH_SCOPE,
  OAUTH_GRANT_TYPE,
  OAUTH_TOKEN_TYPE,
} from "@archestra/shared";
import fastifyFormbody from "@fastify/formbody";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import config from "@/config";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import ConnectionSetupModel from "@/models/connection-setup";
import OAuthAccessTokenModel from "@/models/oauth-access-token";
import OAuthClientModel from "@/models/oauth-client";
import OAuthRefreshTokenModel from "@/models/oauth-refresh-token";
import {
  archestraCliAccount,
  authenticateArchestraCliConnectToken,
  issueArchestraCliGrantForSetups,
} from "@/services/archestra-cli-grant";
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

  test("a fixed grant ends when asked, whatever its refreshes, with no offline access", async ({
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, organization.id, { role: "admin" });
    const startedAt = Date.now();
    const grant = await issueArchestraCliGrantForSetups(
      [await makeSetup({ organizationId: organization.id, userId: user.id })],
      undefined,
      600,
    );
    expect(grant.scope).toBe(
      [
        CONNECT_OAUTH_SCOPE,
        MCP_GATEWAY_OAUTH_SCOPE,
        LLM_PROXY_OAUTH_SCOPE,
      ].join(" "),
    );
    // The connect token ends with the grant, not after the usual 15 minutes.
    expect(grant.expires_in).toBe(600);
    const refreshRow = await OAuthRefreshTokenModel.getByTokenHash(
      OAuthRefreshTokenModel.hashTokenForLookup(grant.refresh_token ?? ""),
    );
    const endsAt = refreshRow?.expiresAt.getTime() ?? 0;
    expect(endsAt).toBeGreaterThanOrEqual(startedAt + 599_000);
    expect(endsAt).toBeLessThanOrEqual(Date.now() + 600_000);

    // A derived token ends no later than the connect token it came from.
    const llm = await exchange({
      subjectToken: grant.access_token,
      scope: LLM_PROXY_OAUTH_SCOPE,
    });
    expect(llm.statusCode, llm.body).toBe(200);
    expect(llm.json().expires_in).toBeLessThanOrEqual(600);
    const derived = await OAuthAccessTokenModel.getByTokenHash(
      OAuthAccessTokenModel.hashTokenForLookup(llm.json().access_token),
    );
    expect(derived?.expiresAt.getTime()).toBeLessThanOrEqual(endsAt);

    // A refresh never moves the end of the grant.
    const refreshed = await token({
      grant_type: "refresh_token",
      client_id: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      refresh_token: grant.refresh_token ?? "",
    });
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    expect(refreshed.json().scope).toBe(grant.scope);
    const rotated = await OAuthRefreshTokenModel.getByTokenHash(
      OAuthRefreshTokenModel.hashTokenForLookup(refreshed.json().refresh_token),
    );
    expect(rotated?.expiresAt.getTime()).toBe(endsAt);
    expect(refreshed.json().expires_at * 1000).toBeLessThanOrEqual(endsAt);
  });

  test("a grant with no lifetime keeps offline access and moves its end at each refresh", async ({
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, organization.id, { role: "admin" });
    const grant = await makeGrant({
      organizationId: organization.id,
      userId: user.id,
    });
    expect(grant.scope.split(" ")).toContain("offline_access");
    expect(grant.expires_in).toBe(900);
    const before = await OAuthRefreshTokenModel.getByTokenHash(
      OAuthRefreshTokenModel.hashTokenForLookup(grant.refresh_token),
    );
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const refreshed = await token({
      grant_type: "refresh_token",
      client_id: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      refresh_token: grant.refresh_token,
    });
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    const after = await OAuthRefreshTokenModel.getByTokenHash(
      OAuthRefreshTokenModel.hashTokenForLookup(refreshed.json().refresh_token),
    );
    expect(after?.expiresAt.getTime()).toBeGreaterThan(
      before?.expiresAt.getTime() ?? 0,
    );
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
    expect(refreshed.json().refresh_token).toMatch(/^cli_rt_/);
    expect(refreshed.json().access_token).toMatch(/^cli_at_/);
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

  test("an exchange that a revocation overtakes issues no token", async ({
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, organization.id, { role: "admin" });
    const grant = await makeGrant({
      organizationId: organization.id,
      userId: user.id,
    });
    const subject = await OAuthAccessTokenModel.getByTokenHash(
      OAuthAccessTokenModel.hashTokenForLookup(grant.access_token),
    );
    const grantId = subject?.grantId ?? "";
    // The revocation commits after the exchange checked its subject token
    // and before it writes the new one: the exchange finds the grant gone.
    const lock = OAuthRefreshTokenModel.lockGrant;
    const overtaken = vi
      .spyOn(OAuthRefreshTokenModel, "lockGrant")
      .mockImplementationOnce(async (params) => {
        await OAuthAccessTokenModel.deleteByGrantId({ grantId, tx: params.tx });
        return lock.call(OAuthRefreshTokenModel, params);
      });
    const exchanged = await exchange({
      subjectToken: grant.access_token,
      scope: LLM_PROXY_OAUTH_SCOPE,
    });
    overtaken.mockRestore();
    expect(exchanged.statusCode).toBe(400);
    expect(exchanged.json().error).toBe("invalid_grant");
    expect(
      await db
        .select({ id: schema.oauthAccessTokensTable.id })
        .from(schema.oauthAccessTokensTable)
        .where(eq(schema.oauthAccessTokensTable.authorizationCodeId, grantId)),
    ).toEqual([]);
  });

  test("a refresh that a revocation overtakes issues no pair", async ({
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, organization.id, { role: "admin" });
    const grant = await makeGrant({
      organizationId: organization.id,
      userId: user.id,
    });
    const subject = await OAuthAccessTokenModel.getByTokenHash(
      OAuthAccessTokenModel.hashTokenForLookup(grant.access_token),
    );
    const grantId = subject?.grantId ?? "";
    // The revocation commits after the refresh read its token and before it
    // rotates it: the refresh finds the grant gone.
    const lock = OAuthRefreshTokenModel.lockGrant;
    const overtaken = vi
      .spyOn(OAuthRefreshTokenModel, "lockGrant")
      .mockImplementationOnce(async (params) => {
        await OAuthAccessTokenModel.deleteByGrantId({ grantId, tx: params.tx });
        await OAuthRefreshTokenModel.deleteByGrantId({
          grantId,
          tx: params.tx,
        });
        return lock.call(OAuthRefreshTokenModel, params);
      });
    const refreshed = await token({
      grant_type: "refresh_token",
      client_id: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      refresh_token: grant.refresh_token,
    });
    overtaken.mockRestore();
    expect(refreshed.statusCode).toBe(400);
    expect(refreshed.json().error).toBe("invalid_grant");
    expect(
      await db
        .select({ id: schema.oauthRefreshTokensTable.id })
        .from(schema.oauthRefreshTokensTable)
        .where(eq(schema.oauthRefreshTokensTable.authorizationCodeId, grantId)),
    ).toEqual([]);
  });

  test("a refresh token presented again just after rotation keeps the grant", async ({
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, organization.id, { role: "admin" });
    const grant = await makeGrant({
      organizationId: organization.id,
      userId: user.id,
    });
    const refresh = () =>
      token({
        grant_type: "refresh_token",
        client_id: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
        refresh_token: grant.refresh_token,
      });
    const first = await refresh();
    const again = await refresh();
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().refresh_token).not.toBe(first.json().refresh_token);
    for (const answer of [first, again]) {
      await expect(
        authenticateArchestraCliConnectToken(answer.json().access_token),
      ).resolves.toMatchObject({ userId: user.id });
    }
  });

  test("tells refresh tokens from access tokens by their prefix", async ({
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, organization.id, { role: "admin" });
    const grant = await makeGrant({
      organizationId: organization.id,
      userId: user.id,
    });
    expect(grant.access_token).toMatch(/^cli_at_/);
    expect(grant.refresh_token).toMatch(/^cli_rt_/);
  });

  test("mints tokens only in the organization the grant was approved in", async ({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const first = await makeOrganization();
    const approvedIn = await makeOrganization();
    const user = await makeUser();
    // A member of the first organization only: the grant's organization is
    // not theirs, so neither its proxy nor the first one's gateway answers.
    await makeMember(user.id, first.id, { role: "admin" });
    const firstGateway = await makeAgent({
      organizationId: first.id,
      agentType: "mcp_gateway",
      access: "org",
    });
    const grant = await makeGrant({
      organizationId: approvedIn.id,
      userId: user.id,
    });

    const llm = await exchange({
      subjectToken: grant.access_token,
      scope: LLM_PROXY_OAUTH_SCOPE,
    });
    expect(llm.statusCode).toBe(400);
    expect(llm.json().error).toBe("invalid_target");

    const mcp = await exchange({
      subjectToken: grant.access_token,
      scope: MCP_GATEWAY_OAUTH_SCOPE,
      resource: gatewayResource(firstGateway.id),
    });
    expect(mcp.statusCode).toBe(400);
    expect(mcp.json().error).toBe("invalid_target");
  });

  test("mints gateway tokens for the endpoint the setup was approved on, and no other", async ({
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
    // The Connect page offered an API host besides the app's own.
    const grant = await makeGrant({
      organizationId: organization.id,
      userId: user.id,
      baseUrl: "https://api.example.com/v1",
    });
    const onApiHost = await exchange({
      subjectToken: grant.access_token,
      scope: MCP_GATEWAY_OAUTH_SCOPE,
      resource: `https://api.example.com/v1/mcp/${gateway.id}`,
    });
    expect(onApiHost.statusCode, onApiHost.body).toBe(200);
    expect(
      await validateOAuthToken(gateway.id, onApiHost.json().access_token),
    ).not.toBeNull();

    const elsewhere = await exchange({
      subjectToken: grant.access_token,
      scope: MCP_GATEWAY_OAUTH_SCOPE,
      resource: `https://other.example.com/v1/mcp/${gateway.id}`,
    });
    expect(elsewhere.statusCode).toBe(400);
    expect(elsewhere.json().error).toBe("invalid_target");
  });

  test("adds the setups of a later approval to the grant the program holds", async ({
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser({ name: "Ada", email: "ada@example.com" });
    const other = await makeUser();
    await makeMember(user.id, organization.id, { role: "admin" });
    await makeMember(other.id, organization.id, { role: "admin" });
    const grant = await makeGrant({
      organizationId: organization.id,
      userId: user.id,
    });
    const first = await authenticateArchestraCliConnectToken(
      grant.access_token,
    );

    const later = await makeSetup({
      organizationId: organization.id,
      userId: user.id,
      clientId: "codex",
    });
    const joined = await issueArchestraCliGrantForSetups(
      [later],
      grant.access_token,
    );
    expect(joined.refresh_token).toBeUndefined();
    const second = await authenticateArchestraCliConnectToken(
      joined.access_token,
    );
    expect(second.grantId).toBe(first.grantId);
    expect((await ConnectionSetupModel.findById(later.id))?.oauthGrantId).toBe(
      first.grantId,
    );

    const anotherAccount = await makeSetup({
      organizationId: organization.id,
      userId: other.id,
      clientId: "codex",
    });
    await expect(
      issueArchestraCliGrantForSetups([anotherAccount], grant.access_token),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(
      (await ConnectionSetupModel.findById(anotherAccount.id))?.oauthGrantId,
    ).toBeNull();

    await expect(archestraCliAccount(first.grantId)).resolves.toEqual({
      email: "ada@example.com",
      name: "Ada",
      organizationName: organization.name,
    });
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

  async function makeSetup(params: {
    organizationId: string;
    userId: string;
    clientId?: "claude-code" | "codex";
    baseUrl?: string;
  }) {
    const { setup } = await ConnectionSetupModel.create({
      organizationId: params.organizationId,
      userId: params.userId,
      clientId: params.clientId ?? "claude-code",
      platform: "linux",
      baseUrl: params.baseUrl ?? "http://localhost:3000/v1",
      expiresAt: new Date(Date.now() + 600_000),
    });
    return setup;
  }

  async function makeGrant(params: {
    organizationId: string;
    userId: string;
    baseUrl?: string;
  }) {
    const grant = await issueArchestraCliGrantForSetups([
      await makeSetup(params),
    ]);
    return { ...grant, refresh_token: grant.refresh_token ?? "" };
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
