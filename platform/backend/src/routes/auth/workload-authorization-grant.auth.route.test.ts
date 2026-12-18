// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { lookup } from "node:dns/promises";
import formbody from "@fastify/formbody";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";
import config from "@/config";
import db, { schema } from "@/database";
import { enterpriseTier } from "@/enterprise-tier";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import AgentModel from "@/models/agent";
import AuditLogModel from "@/models/audit-log";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import OAuthAccessTokenModel from "@/models/oauth-access-token";
import OauthClientFederatedCredentialModel from "@/models/oauth-client-federated-credential";
import WorkloadIdentityProviderModel from "@/models/workload-identity-provider";
import authRoutes from "@/routes/auth";
import { validateMCPGatewayToken } from "@/routes/mcp-gateway/utils";
import { oidcIssuerKeys } from "@/services/workload-identity/oidc-issuer-keys";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { spyOnLogger } from "@/test/logging";
import { useMswServer } from "@/test/msw";
import type { FederatedCredentialClaimConditions } from "@/types/service-account-federated-credential";
import type { WorkloadIdentityProviderKeySource } from "@/types/workload-identity-provider";

// DNS is the process boundary the SSRF guard resolves through.
vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));

spyOnLogger();
setupTestCacheManager();

const ISSUER = "https://acme.agents.platform.example";
/** An issuer that publishes RFC 8414 metadata only, on a path. */
const PATH_ISSUER = "https://platform.example/tenants/acme";
const JWKS_URL = "https://keys.platform.example/acme.json";
const AGENT = "agent/7f3d9as3";
const GRANT_TYPE = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const UNTRUSTED =
  "The grant's issuer is not a workload identity provider trusted for this MCP gateway. The administrator of this authorization server must add it.";

let signingKey: CryptoKey;
let publicJwk: JWK;

useMswServer(
  http.get(`${ISSUER}/.well-known/openid-configuration`, () =>
    HttpResponse.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/keys` }),
  ),
  http.get(`${ISSUER}/keys`, () => HttpResponse.json({ keys: [publicJwk] })),
  // No OIDC discovery under the path issuer: only RFC 8414 metadata, at the
  // inserted-path URL.
  http.get(
    `${PATH_ISSUER}/.well-known/openid-configuration`,
    () => new HttpResponse(null, { status: 404 }),
  ),
  http.get(
    "https://platform.example/.well-known/oauth-authorization-server/tenants/acme",
    () =>
      HttpResponse.json({ issuer: PATH_ISSUER, jwks_uri: `${ISSUER}/keys` }),
  ),
  http.get(JWKS_URL, () => HttpResponse.json({ keys: [publicJwk] })),
);

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  signingKey = privateKey as CryptoKey;
  publicJwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256" };
});

describe("POST /api/auth/oauth2/token with a Workload Authorization Grant", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let authorId: string;
  let gatewayId: string;
  let otherGatewayId: string;
  let clientId: string;
  let oauthClientId: string;
  let providerId: string;
  let credentialId: string;

  beforeEach(async ({ makeOrganization, makeUser, makeAgent }) => {
    config.authRateLimitDisabled = true;
    app = createFastifyInstance();
    await app.register(formbody);
    await app.register(authRoutes);
    oidcIssuerKeys.clear();
    vi.mocked(lookup).mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
    ] as never);
    organizationId = (await makeOrganization()).id;
    authorId = (await makeUser()).id;
    gatewayId = (await makeAgent({ organizationId, agentType: "mcp_gateway" }))
      .id;
    otherGatewayId = (
      await makeAgent({ organizationId, agentType: "mcp_gateway" })
    ).id;
    const created = await ManagedOauthClientModel.create({
      organizationId,
      name: "acme agents",
      // Broader than the grant ever yields: the token must still be mcp only.
      scopes: ["mcp", "llm:proxy"],
      allowedGatewayIds: [gatewayId, otherGatewayId],
      authorId,
    });
    clientId = created.oauthClient.clientId;
    oauthClientId = created.oauthClient.id;
    ({ providerId, credentialId } = await trust({ oauthClientId }));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
  });

  test("issues an mcp-only token bound to the requested gateway, with no client and no refresh token", async () => {
    const result = await exchange(
      await grant({ nickname: `${"n".repeat(70)}`, scope: "mcp tickets:read" }),
    );

    expect(result.statusCode, result.body).toBe(200);
    const body = result.json();
    expect(body).toMatchObject({ token_type: "Bearer", scope: "mcp" });
    expect(body.refresh_token).toBeUndefined();
    // The grant lives five minutes; the token at most five more.
    expect(body.expires_in).toBeGreaterThan(500);
    expect(body.expires_in).toBeLessThanOrEqual(600);

    const stored = await OAuthAccessTokenModel.getByTokenHash(
      OAuthAccessTokenModel.hashTokenForLookup(body.access_token),
    );
    expect(stored).toMatchObject({
      clientId,
      scopes: ["mcp"],
      boundGatewayId: gatewayId,
    });
    const agents =
      await OauthClientFederatedCredentialModel.listAgents(credentialId);
    expect(agents).toMatchObject([
      { id: stored?.workloadAgentId, subject: AGENT, nickname: "n".repeat(64) },
    ]);

    // Works at the gateway it named, and at no other the client allows.
    expect(
      await validateMCPGatewayToken(gatewayId, body.access_token),
    ).toMatchObject({ organizationId });
    expect(
      await validateMCPGatewayToken(otherGatewayId, body.access_token),
    ).toBeNull();

    const [row] = await auditRows();
    expect(row).toMatchObject({
      action: "oauthClient.token_exchanged",
      outcome: "success",
      resourceId: oauthClientId,
      after: {
        grant: "workload_authorization_grant",
        federatedCredentialId: credentialId,
        workloadIdentityProviderId: providerId,
        subject: AGENT,
        gatewayId,
      },
    });
  });

  test.each<{
    name: string;
    issuer: string;
    keySource: WorkloadIdentityProviderKeySource;
    jwksUrl?: string;
  }>([
    { name: "OIDC discovery", issuer: ISSUER, keySource: "issuer_metadata" },
    {
      name: "RFC 8414 metadata on a path issuer",
      issuer: PATH_ISSUER,
      keySource: "issuer_metadata",
    },
    {
      name: "a JWK Set URL",
      issuer: "https://no-metadata.platform.example",
      keySource: "jwks_url",
      jwksUrl: JWKS_URL,
    },
  ])(
    "verifies with keys read from $name",
    async ({ issuer, keySource, jwksUrl }) => {
      await forgetCredential();
      await trust({ oauthClientId, issuer, keySource, jwksUrl, jwks: null });

      const result = await exchange(await grant({}, { issuer }));

      expect(result.statusCode, result.body).toBe(200);
    },
  );

  test("leaves an assertion of another type to the ID-JAG grant", async () => {
    const result = await exchange(await grant({}, { typ: "oauth-id-jag+jwt" }));

    // ID-JAG needs a client; a Workload Authorization Grant would not.
    expect(result.statusCode).not.toBe(200);
    expect(result.json().error).toBe("invalid_client");
    expect(await auditRows()).toEqual([]);
  });

  test("refuses an issuer no credential of the gateway's organization trusts, even one another organization trusts", async ({
    makeOrganization,
    makeUser,
  }) => {
    const other = await makeOrganization();
    const otherAuthor = await makeUser();
    const theirs = await ManagedOauthClientModel.create({
      organizationId: other.id,
      name: "theirs",
      scopes: ["mcp"],
      allowedGatewayIds: [gatewayId],
      authorId: otherAuthor.id,
    });
    const theirIssuer = "https://other.platform.example";
    await trust({
      oauthClientId: theirs.oauthClient.id,
      organizationId: other.id,
      issuer: theirIssuer,
    });

    const result = await exchange(await grant({}, { issuer: theirIssuer }));

    expect(result.statusCode).toBe(400);
    expect(result.json()).toEqual({
      error: "invalid_grant",
      error_description: UNTRUSTED,
    });
  });

  test("tells credentials on a shared issuer apart by their claim conditions, and refuses a grant matching none", async () => {
    await forgetCredential();
    const second = await ManagedOauthClientModel.create({
      organizationId,
      name: "tenant b agents",
      scopes: ["mcp"],
      allowedGatewayIds: [gatewayId],
      authorId,
    });
    await trust({ oauthClientId, claimConditions: { tenant: "a" } });
    await trust({
      oauthClientId: second.oauthClient.id,
      claimConditions: { tenant: "b" },
    });

    const forB = await exchange(await grant({ tenant: "b" }));
    const without = await exchange(await grant());

    expect(forB.statusCode, forB.body).toBe(200);
    const stored = await OAuthAccessTokenModel.getByTokenHash(
      OAuthAccessTokenModel.hashTokenForLookup(forB.json().access_token),
    );
    expect(stored?.clientId).toBe(second.oauthClient.clientId);
    expect(without.json()).toEqual({
      error: "invalid_grant",
      error_description: UNTRUSTED,
    });
  });

  test("refuses to save a credential that admits agents another one could also match", async () => {
    // The default credential admits every agent of the provider.
    await expect(
      trust({ oauthClientId, claimConditions: { tenant: "a" } }),
    ).rejects.toThrow("a grant could match both");

    await forgetCredential();
    await trust({ oauthClientId, claimConditions: { tenant: "a" } });
    await expect(
      trust({ oauthClientId, claimConditions: { region: "eu" } }),
    ).rejects.toThrow("a grant could match both");
    await expect(
      trust({ oauthClientId, claimConditions: { tenant: "b", region: "eu" } }),
    ).resolves.toBeDefined();
  });

  test("spends a grant for every organization that trusts its issuer", async ({
    makeOrganization,
    makeUser,
    makeAgent,
  }) => {
    const other = await makeOrganization();
    const theirGateway = await makeAgent({
      organizationId: other.id,
      agentType: "mcp_gateway",
    });
    const theirs = await ManagedOauthClientModel.create({
      organizationId: other.id,
      name: "theirs",
      scopes: ["mcp"],
      allowedGatewayIds: [theirGateway.id],
      authorId: (await makeUser()).id,
    });
    await trust({
      oauthClientId: theirs.oauthClient.id,
      organizationId: other.id,
    });
    const assertion = await grant();

    const here = await exchange(assertion);
    const there = await exchange(
      assertion,
      `${config.frontendBaseUrl}/v1/mcp/${theirGateway.id}`,
    );

    expect(here.statusCode, here.body).toBe(200);
    expect(there.statusCode).toBe(400);
    expect(there.json().error_description).toContain("already used");
  });

  test("refuses a grant signed by a key the provider does not publish", async () => {
    const { privateKey } = await generateKeyPair("ES256");

    const result = await exchange(
      await grant({}, { key: privateKey as CryptoKey }),
    );

    // Answered as an unknown issuer would be: a forged grant learns nothing.
    expect(result.statusCode).toBe(400);
    expect(result.json()).toEqual({
      error: "invalid_grant",
      error_description: UNTRUSTED,
    });
    const [row] = await auditRows();
    expect(row).toMatchObject({ outcome: "failure" });
  });

  test("refuses a symmetric algorithm before looking for a provider", async () => {
    const hs256 = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256", typ: "oauth-wag+jwt" })
      .setIssuer(ISSUER)
      .setSubject(AGENT)
      .setAudience(config.frontendBaseUrl)
      .setIssuedAt()
      .setExpirationTime("5m")
      .setJti(crypto.randomUUID())
      .sign(new TextEncoder().encode("a-shared-secret-that-is-long-enough"));

    const result = await exchange(hs256);

    expect(result.statusCode).toBe(400);
    expect(result.json().error).toBe("invalid_grant");
    expect(await auditRows()).toEqual([]);
  });

  test("accepts this server's issuer as the audience, with or without a trailing slash, and nothing else", async () => {
    const slashed = await exchange(
      await grant({}, { audience: `${config.frontendBaseUrl}/` }),
    );
    const tokenEndpoint = await exchange(
      await grant(
        {},
        { audience: `${config.frontendBaseUrl}/api/auth/oauth2/token` },
      ),
    );

    expect(slashed.statusCode, slashed.body).toBe(200);
    expect(tokenEndpoint.json().error).toBe("invalid_grant");
  });

  test.each([
    { name: "expired", iat: -900, exp: -600, says: "expired" },
    { name: "valid for over an hour", iat: 0, exp: 3700, says: "short-lived" },
    { name: "issued in the future", iat: 300, exp: 600, says: "clock" },
  ])("refuses a grant that is $name", async ({ iat, exp, says }) => {
    const result = await exchange(await grant({}, { iat, exp }));

    expect(result.statusCode).toBe(400);
    expect(result.json().error).toBe("invalid_grant");
    expect(result.json().error_description).toContain(says);
  });

  test("refuses a grant presented twice, also in the clock-skew window after it expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const assertion = await grant({}, { exp: 60 });

    const first = await exchange(assertion);
    const again = await exchange(assertion);
    // Past `exp`, but still inside the skew the verifier allows.
    vi.setSystemTime(Date.now() + 80_000);
    const afterExpiry = await exchange(assertion);

    expect(first.statusCode, first.body).toBe(200);
    for (const replay of [again, afterExpiry]) {
      expect(replay.statusCode).toBe(400);
      expect(replay.json().error_description).toContain("already used");
    }
  });

  test.each([
    { name: "missing", resource: () => null },
    {
      name: "on an origin this deployment is not configured with",
      resource: (id: string) => `https://elsewhere.example/v1/mcp/${id}`,
    },
    {
      name: "a gateway URL with a query",
      resource: (id: string) => `${config.frontendBaseUrl}/v1/mcp/${id}?x=1`,
    },
    {
      name: "a gateway URL with a further path segment",
      resource: (id: string) => `${config.frontendBaseUrl}/v1/mcp/${id}/sse`,
    },
    {
      name: "an unknown gateway",
      resource: () => `${config.frontendBaseUrl}/v1/mcp/${crypto.randomUUID()}`,
    },
  ])("refuses a resource that is $name", async ({ resource }) => {
    const result = await exchange(await grant(), resource(gatewayId));

    expect(result.statusCode).toBe(400);
    expect(result.json().error).toBe("invalid_target");
  });

  test("refuses a gateway the provider's client is not allowed on", async ({
    makeAgent,
  }) => {
    const notAllowed = await makeAgent({
      organizationId,
      agentType: "mcp_gateway",
    });

    const result = await exchange(
      await grant(),
      `${config.frontendBaseUrl}/v1/mcp/${notAllowed.id}`,
    );

    expect(result.statusCode).toBe(400);
    expect(result.json().error).toBe("invalid_target");
    const [row] = await auditRows();
    expect(row).toMatchObject({
      outcome: "denied",
      after: { reason: "gateway_not_allowed" },
    });
  });

  test.each([
    { name: "leaves out mcp", scope: "tickets:read" },
    { name: "is not a string", scope: ["mcp"] },
  ])("refuses a grant whose scope claim $name", async ({ scope }) => {
    const result = await exchange(await grant({ scope }));

    expect(result.statusCode).toBe(400);
    expect(result.json().error).toBe("invalid_scope");
  });

  test("grants a requested scope the grant asserts", async () => {
    const result = await exchange(
      await grant({ scope: "mcp tickets:read" }),
      undefined,
      "mcp",
    );

    expect(result.statusCode).toBe(200);
    expect(result.json().scope).toBe("mcp");
  });

  test.each([
    {
      name: "the grant asserts but this server never issues",
      scope: "mcp tickets:read",
    },
    { name: "beyond the grant", scope: "mcp admin" },
  ])("refuses a requested scope $name", async ({ scope }) => {
    const result = await exchange(
      await grant({ scope: "mcp tickets:read" }),
      undefined,
      scope,
    );

    expect(result.statusCode).toBe(400);
    expect(result.json().error).toBe("invalid_scope");
    const [row] = await auditRows();
    expect(row).toMatchObject({
      outcome: "denied",
      after: { reason: "scope_not_allowed" },
    });
  });

  test("refuses every grant of a credential whose client lacks the mcp scope", async () => {
    await forgetCredential();
    const proxyOnly = await ManagedOauthClientModel.create({
      organizationId,
      name: "proxy only",
      scopes: ["llm:proxy"],
      allowedGatewayIds: [gatewayId],
      authorId,
    });
    await trust({ oauthClientId: proxyOnly.oauthClient.id });

    const result = await exchange(await grant());

    expect(result.statusCode).toBe(400);
    expect(result.json().error).toBe("invalid_scope");
  });

  test("takes the gateway by its slug, as the gateway's own metadata names it", async () => {
    const gateway = await AgentModel.findById(gatewayId);

    const result = await exchange(
      await grant(),
      `${config.frontendBaseUrl}/v1/mcp/${gateway?.slug}`,
    );

    expect(result.statusCode, result.body).toBe(200);
    expect(
      (await storedToken(result.json().access_token))?.boundGatewayId,
    ).toBe(gatewayId);
  });

  test("stops admitting agents at the credential's limit, and still serves the ones it knows", async () => {
    await db
      .update(schema.oauthClientFederatedCredentialsTable)
      .set({ maxAgents: 1 })
      .where(eq(schema.oauthClientFederatedCredentialsTable.id, credentialId));

    const first = await exchange(await grant());
    const second = await exchange(await grant({ sub: "agent/another" }));
    const firstAgain = await exchange(await grant());

    expect(first.statusCode, first.body).toBe(200);
    expect(second.statusCode).toBe(400);
    expect(second.json().error).toBe("invalid_grant");
    expect(second.json().error_description).toContain("as many agents");
    expect(firstAgain.statusCode, firstAgain.body).toBe(200);
  });

  test("refuses every agent once the credential's client is disabled", async () => {
    await db
      .update(schema.oauthClientsTable)
      .set({ disabled: true })
      .where(eq(schema.oauthClientsTable.id, oauthClientId));

    const result = await exchange(await grant());

    expect(result.statusCode).toBe(400);
    expect(result.json()).toEqual({
      error: "invalid_grant",
      error_description: UNTRUSTED,
    });
  });

  test("is refused without the enterprise tier", async () => {
    const licensed = config.enterpriseFeatures.core;
    config.enterpriseFeatures.core = false;
    enterpriseTier.setUserCountForTesting(9999);
    try {
      const result = await exchange(await grant());

      expect(result.statusCode).toBe(400);
      expect(result.json().error).toBe("invalid_grant");
      expect(result.json().error_description).toContain("enterprise");
    } finally {
      config.enterpriseFeatures.core = licensed;
      enterpriseTier.setUserCountForTesting(0);
    }
  });

  describe("revocation", () => {
    let accessToken: string;

    beforeEach(async () => {
      const result = await exchange(await grant());
      expect(result.statusCode, result.body).toBe(200);
      accessToken = result.json().access_token;
    });

    test("deleting the credential revokes the tokens it issued", async () => {
      await forgetCredential();

      expect(await validateMCPGatewayToken(gatewayId, accessToken)).toBeNull();
    });

    test("forgetting the agent revokes its tokens", async () => {
      const [agent] =
        await OauthClientFederatedCredentialModel.listAgents(credentialId);

      await OauthClientFederatedCredentialModel.deleteAgent({
        id: agent.id,
        credentialId,
      });

      expect(await validateMCPGatewayToken(gatewayId, accessToken)).toBeNull();
    });

    test("new claim conditions revoke the tokens and forget the agents; a new limit does neither", async () => {
      const limited = await OauthClientFederatedCredentialModel.update({
        existing: await credential(),
        fields: { ...fieldsOf(await credential()), maxAgents: 5 },
      });
      expect(
        await validateMCPGatewayToken(gatewayId, accessToken),
      ).not.toBeNull();
      expect(limited).toMatchObject({
        ok: true,
        credential: { agentCount: 1 },
      });

      const narrowed = await OauthClientFederatedCredentialModel.update({
        existing: await credential(),
        fields: {
          ...fieldsOf(await credential()),
          claimConditions: { tenant: "a" },
        },
      });

      expect(await validateMCPGatewayToken(gatewayId, accessToken)).toBeNull();
      expect(narrowed).toMatchObject({
        ok: true,
        credential: { agentCount: 0 },
      });
    });

    test("new provider keys revoke the tokens and forget the agents of every credential that trusts it", async () => {
      const existing = await WorkloadIdentityProviderModel.findById({
        id: providerId,
        organizationId,
      });
      if (!existing) throw new Error("provider not found");
      const { publicKey } = await generateKeyPair("ES256");

      await WorkloadIdentityProviderModel.update({
        existing,
        fields: {
          name: existing.name,
          issuer: existing.issuer,
          keySource: "inline_jwks",
          jwksUrl: null,
          jwks: { keys: [{ ...(await exportJWK(publicKey)), kid: "k2" }] },
        },
      });

      expect(await validateMCPGatewayToken(gatewayId, accessToken)).toBeNull();
      expect(
        await OauthClientFederatedCredentialModel.listAgents(credentialId),
      ).toEqual([]);
      // A grant the old keys signed no longer says which issuers are trusted.
      expect((await exchange(await grant())).json()).toEqual({
        error: "invalid_grant",
        error_description: UNTRUSTED,
      });
    });

    async function credential() {
      const row = await OauthClientFederatedCredentialModel.findById({
        id: credentialId,
        oauthClientId,
        organizationId,
      });
      if (!row) throw new Error("credential not found");
      return row;
    }
  });

  // === Helpers

  /**
   * Admit any agent of an issuer's provider to a client; the organization's
   * provider for the issuer is added with pasted keys unless told otherwise.
   */
  async function trust(params: {
    oauthClientId: string;
    organizationId?: string;
    issuer?: string;
    keySource?: WorkloadIdentityProviderKeySource;
    jwksUrl?: string;
    jwks?: { keys: JWK[] } | null;
    claimConditions?: FederatedCredentialClaimConditions;
  }): Promise<{ providerId: string; credentialId: string }> {
    const org = params.organizationId ?? organizationId;
    const issuer = params.issuer ?? ISSUER;
    const provider =
      (await WorkloadIdentityProviderModel.findByIssuer({
        organizationId: org,
        issuer,
      })) ??
      (await WorkloadIdentityProviderModel.create({
        organizationId: org,
        name: `provider ${crypto.randomUUID()}`,
        issuer,
        keySource: params.keySource ?? "inline_jwks",
        jwksUrl: params.jwksUrl ?? null,
        jwks:
          params.jwks === undefined
            ? { keys: [publicJwk as Record<string, unknown>] }
            : (params.jwks as { keys: Record<string, unknown>[] } | null),
        createdBy: null,
      }));
    const saved = await OauthClientFederatedCredentialModel.create({
      organizationId: org,
      oauthClientId: params.oauthClientId,
      name: `agents ${crypto.randomUUID()}`,
      providerId: provider.id,
      admits: "any_agent",
      audience: null,
      subject: null,
      claimConditions: params.claimConditions ?? {},
      maxAgents: 1000,
      createdBy: null,
    });
    if (!saved.ok) throw new Error(saved.conflict);
    return { providerId: provider.id, credentialId: saved.credential.id };
  }

  async function forgetCredential() {
    await OauthClientFederatedCredentialModel.delete({
      id: credentialId,
      oauthClientId,
      organizationId,
    });
  }

  async function exchange(
    assertion: string,
    // Null leaves the parameter out of the request.
    resource: string | null = `${config.frontendBaseUrl}/v1/mcp/${gatewayId}`,
    scope?: string,
  ) {
    return app.inject({
      method: "POST",
      url: "/api/auth/oauth2/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        grant_type: GRANT_TYPE,
        assertion,
        ...(resource ? { resource } : {}),
        ...(scope !== undefined ? { scope } : {}),
      }).toString(),
    });
  }

  async function storedToken(accessToken: string) {
    return OAuthAccessTokenModel.getByTokenHash(
      OAuthAccessTokenModel.hashTokenForLookup(accessToken),
    );
  }

  async function auditRows() {
    const { data } = await AuditLogModel.findPaginated({
      organizationId,
      action: "oauthClient.token_exchanged",
      limit: 10,
      offset: 0,
    });
    return data;
  }
});

/**
 * A Workload Authorization Grant as a platform would sign it. `iat` and `exp`
 * are seconds from now.
 */
async function grant(
  claims: Record<string, unknown> = {},
  options: {
    key?: CryptoKey;
    typ?: string;
    issuer?: string;
    audience?: string;
    iat?: number;
    exp?: number;
  } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const { sub, ...rest } = claims;
  return new SignJWT(rest)
    .setProtectedHeader({
      alg: "ES256",
      kid: "k1",
      typ: options.typ ?? "oauth-wag+jwt",
    })
    .setIssuer(options.issuer ?? ISSUER)
    .setSubject((sub as string | undefined) ?? AGENT)
    .setAudience(options.audience ?? config.frontendBaseUrl)
    .setIssuedAt(now + (options.iat ?? 0))
    .setExpirationTime(now + (options.exp ?? 300))
    .setJti(crypto.randomUUID())
    .sign(options.key ?? signingKey);
}

/** A stored credential's fields, as the model's update takes them. */
function fieldsOf(
  row: NonNullable<
    Awaited<ReturnType<typeof OauthClientFederatedCredentialModel.findById>>
  >,
) {
  return {
    name: row.name,
    providerId: row.providerId,
    admits: row.admits,
    audience: row.audience,
    subject: row.subject,
    claimConditions: row.claimConditions,
    maxAgents: row.maxAgents,
  };
}
