// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { ADMIN_ROLE_NAME } from "@archestra/shared";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AuditLogModel from "@/models/audit-log";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";
import { drainBackgroundWork } from "@/utils/background-work";
import oauthClientWorkloadIdentityProviderRoutes from "./oauth-client-workload-identity-provider.routes";

const JWKS = {
  keys: [
    {
      kty: "EC",
      crv: "P-256",
      kid: "key-2026-10",
      x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU",
      y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0",
    },
  ],
};

const VALID = {
  name: "Acme agents",
  issuer: "https://acme.agents.platform.example",
  keySource: "issuer_metadata",
};

describe("POST /api/oauth-clients/:id/workload-identity-providers", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let caller: User;
  let oauthClientId: string;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    organizationId = (await makeOrganization()).id;
    caller = await makeUser();
    await makeMember(caller.id, organizationId, { role: ADMIN_ROLE_NAME });
    // Authored by the caller, so its grants name them.
    oauthClientId = (
      await ManagedOauthClientModel.create({
        organizationId,
        name: "partner agents",
        scopes: ["mcp"],
        authorId: caller.id,
      })
    ).oauthClient.id;

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      request.user = caller;
      request.organizationId = organizationId;
      request.authMethod = "session";
    });
    registerAuditLogHook(app);
    await app.register(oauthClientWorkloadIdentityProviderRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  test("trusts a provider, lists it, and audits the change", async () => {
    const created = await create(VALID);

    expect(created.statusCode, created.body).toBe(200);
    expect(created.json()).toMatchObject({
      ...VALID,
      oauthClientId,
      jwksUrl: null,
      jwks: null,
      claimName: null,
      claimValue: null,
      maxAgents: 1000,
      agentCount: 0,
    });
    const listed = await app.inject({
      method: "GET",
      url: `/api/oauth-clients/${oauthClientId}/workload-identity-providers`,
    });
    expect(listed.json()).toEqual([created.json()]);

    await drainBackgroundWork();
    const { data } = await AuditLogModel.findPaginated({
      organizationId,
      resourceType: "oauthClientWorkloadIdentityProvider",
      limit: 10,
      offset: 0,
    });
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      action: "oauthClientWorkloadIdentityProvider.created",
      outcome: "success",
      resourceId: created.json().id,
      after: { issuer: VALID.issuer, keySource: "issuer_metadata" },
    });
  });

  test("refuses a client that signs users in rather than itself", async () => {
    oauthClientId = (
      await ManagedOauthClientModel.create({
        organizationId,
        name: "web app",
        grantType: "authorization_code",
        redirectUris: ["https://app.example.com/callback"],
        authorId: caller.id,
      })
    ).oauthClient.id;

    expect((await create(VALID)).statusCode).toBe(400);
  });

  test.each([
    {
      name: "a JWK Set URL source without a URL",
      body: { ...VALID, keySource: "jwks_url" },
    },
    {
      name: "pasted keys without keys",
      body: { ...VALID, keySource: "inline_jwks" },
    },
    {
      name: "pasted keys on a source that fetches them",
      body: { ...VALID, jwks: JWKS },
    },
    {
      name: "a private key among the pasted keys",
      body: {
        ...VALID,
        keySource: "inline_jwks",
        jwks: { keys: [{ ...JWKS.keys[0], d: "private" }] },
      },
    },
    {
      name: "a claim name without a value",
      body: { ...VALID, claimName: "tenant" },
    },
    {
      name: "a registered claim as the telling-apart claim",
      body: { ...VALID, claimName: "sub", claimValue: "agent" },
    },
    {
      name: "an issuer with a query",
      body: { ...VALID, issuer: "https://platform.example/?tenant=acme" },
    },
  ])("refuses $name", async ({ body }) => {
    expect((await create(body)).statusCode).toBe(400);
  });

  test.each([
    {
      name: "a private issuer",
      body: { ...VALID, issuer: "https://10.0.0.5" },
    },
    {
      name: "a plain-http issuer",
      body: { ...VALID, issuer: "http://platform.example" },
    },
    {
      name: "a loopback JWK Set URL",
      body: {
        ...VALID,
        keySource: "jwks_url",
        jwksUrl: "https://localhost/keys.json",
      },
    },
  ])(
    "refuses $name when the server would have to fetch its keys",
    async ({ body }) => {
      const result = await create(body);

      expect(result.statusCode).toBe(400);
      expect(result.json().error.message).toContain("paste its keys");
    },
  );

  test("accepts an issuer on a private host when its keys are pasted: nothing is fetched", async () => {
    const result = await create({
      ...VALID,
      issuer: "https://platform.internal.corp",
      keySource: "inline_jwks",
      jwks: JWKS,
    });

    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().jwks).toEqual(JWKS);
  });

  describe("one issuer, more than once in an organization", () => {
    test("refuses a second provider for an issuer already trusted without a claim, on any client", async () => {
      await create(VALID);
      const otherClientId = (
        await ManagedOauthClientModel.create({
          organizationId,
          name: "second client",
          scopes: ["mcp"],
          authorId: caller.id,
        })
      ).oauthClient.id;

      const plain = await create({ ...VALID, name: "again" }, otherClientId);
      const claimed = await create(
        { ...VALID, name: "claimed", claimName: "tenant", claimValue: "a" },
        otherClientId,
      );

      expect(plain.statusCode).toBe(409);
      expect(claimed.statusCode).toBe(409);
    });

    test("allows providers told apart by one claim, and refuses a different claim or a repeated value", async () => {
      const tenantA = { ...VALID, claimName: "tenant", claimValue: "a" };
      expect((await create(tenantA)).statusCode).toBe(200);

      const tenantB = await create({
        ...tenantA,
        name: "tenant b",
        claimValue: "b",
      });
      const sameValue = await create({ ...tenantA, name: "tenant a again" });
      const otherClaim = await create({
        ...tenantA,
        name: "by org",
        claimName: "org",
      });
      const noClaim = await create({ ...VALID, name: "everyone" });

      expect(tenantB.statusCode, tenantB.body).toBe(200);
      expect(sameValue.statusCode).toBe(409);
      expect(otherClaim.statusCode).toBe(409);
      expect(otherClaim.json().error.message).toContain('"tenant"');
      expect(noClaim.statusCode).toBe(409);
    });

    test("leaves another organization free to trust the same issuer", async ({
      makeOrganization,
      makeUser,
      makeMember,
    }) => {
      await create(VALID);
      const otherOrganizationId = (await makeOrganization()).id;
      const other = await makeUser();
      await makeMember(other.id, otherOrganizationId, {
        role: ADMIN_ROLE_NAME,
      });
      const theirClientId = (
        await ManagedOauthClientModel.create({
          organizationId: otherOrganizationId,
          name: "their agents",
          scopes: ["mcp"],
          authorId: other.id,
        })
      ).oauthClient.id;
      caller = other;
      organizationId = otherOrganizationId;

      expect((await create(VALID, theirClientId)).statusCode).toBe(200);
    });
  });

  test("refuses a caller with no access to the client", async ({
    makeUser,
    makeMember,
  }) => {
    const stranger = await makeUser();
    await makeMember(stranger.id, organizationId);
    caller = stranger;

    const result = await create(VALID);

    expect([403, 404]).toContain(result.statusCode);
  });

  async function create(payload: unknown, clientId = oauthClientId) {
    return app.inject({
      method: "POST",
      url: `/api/oauth-clients/${clientId}/workload-identity-providers`,
      payload: payload as Record<string, unknown>,
    });
  }
});
