// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { ADMIN_ROLE_NAME } from "@archestra/shared";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AuditLogModel from "@/models/audit-log";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";
import { drainBackgroundWork } from "@/utils/background-work";
import workloadIdentityProviderRoutes from "./workload-identity-provider.routes";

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

describe("POST /api/workload-identity-providers", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let caller: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    organizationId = (await makeOrganization()).id;
    caller = await makeUser();
    await makeMember(caller.id, organizationId, { role: ADMIN_ROLE_NAME });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      request.user = caller;
      request.organizationId = organizationId;
      request.authMethod = "session";
    });
    registerAuditLogHook(app);
    await app.register(workloadIdentityProviderRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  test("adds a provider, lists it, and audits the change", async () => {
    const created = await create(VALID);

    expect(created.statusCode, created.body).toBe(200);
    expect(created.json()).toMatchObject({
      ...VALID,
      jwksUrl: null,
      jwks: null,
      trustedBy: [],
    });
    const listed = await app.inject({
      method: "GET",
      url: "/api/workload-identity-providers",
    });
    expect(listed.json()).toEqual([created.json()]);

    await drainBackgroundWork();
    const { data } = await AuditLogModel.findPaginated({
      organizationId,
      resourceType: "workloadIdentityProvider",
      limit: 10,
      offset: 0,
    });
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      action: "workloadIdentityProvider.created",
      outcome: "success",
      resourceId: created.json().id,
      after: { issuer: VALID.issuer, keySource: "issuer_metadata" },
    });
  });

  test("keeps the pasted keys it was given", async () => {
    const created = await create({
      ...VALID,
      keySource: "inline_jwks",
      jwks: JWKS,
    });

    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().jwks).toEqual(JWKS);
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
      name: "keys with a source that reads them elsewhere",
      body: { ...VALID, jwks: JWKS },
    },
    {
      name: "a private key",
      body: {
        ...VALID,
        keySource: "inline_jwks",
        jwks: { keys: [{ ...JWKS.keys[0], d: "secret" }] },
      },
    },
    {
      name: "an issuer with a query",
      body: { ...VALID, issuer: `${VALID.issuer}?tenant=a` },
    },
  ])("rejects $name", async ({ body }) => {
    expect((await create(body)).statusCode).toBe(400);
  });

  test.each([
    { name: "a plain http issuer", issuer: "http://acme.example" },
    { name: "a private issuer", issuer: "https://10.0.0.5" },
  ])("refuses to fetch keys from $name", async ({ issuer }) => {
    const result = await create({ ...VALID, issuer });

    expect(result.statusCode).toBe(400);
    expect(result.json().error.message).toContain("paste its keys");
  });

  test("accepts an issuer on a private host when its keys are pasted: nothing is fetched", async () => {
    const result = await create({
      ...VALID,
      issuer: "https://agents.internal.corp",
      keySource: "inline_jwks",
      jwks: JWKS,
    });

    expect(result.statusCode, result.body).toBe(200);
  });

  test("refuses a second provider for the same issuer or with the same name", async () => {
    expect((await create(VALID)).statusCode).toBe(200);

    const sameIssuer = await create({ ...VALID, name: "Other" });
    const sameName = await create({
      ...VALID,
      issuer: "https://other.platform.example",
    });

    expect(sameIssuer.statusCode).toBe(409);
    expect(sameIssuer.json().error.message).toContain("for that issuer");
    expect(sameName.statusCode).toBe(409);
    expect(sameName.json().error.message).toContain("with that name");
  });

  test("leaves another organization free to add the same issuer", async ({
    makeOrganization,
  }) => {
    expect((await create(VALID)).statusCode).toBe(200);
    organizationId = (await makeOrganization()).id;

    expect((await create(VALID)).statusCode).toBe(200);
  });

  function create(body: Record<string, unknown>) {
    return app.inject({
      method: "POST",
      url: "/api/workload-identity-providers",
      payload: body,
    });
  }
});
