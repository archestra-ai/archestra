// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { ADMIN_ROLE_NAME } from "@archestra/shared";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AuditLogModel from "@/models/audit-log";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import OauthClientFederatedCredentialModel from "@/models/oauth-client-federated-credential";
import WorkloadIdentityProviderModel from "@/models/workload-identity-provider";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";
import { drainBackgroundWork } from "@/utils/background-work";
import workloadIdentityProviderRoutes from "./workload-identity-provider.routes";

const ISSUER = "https://acme.agents.platform.example";

describe("PATCH /api/workload-identity-providers/:id", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let caller: User;
  let providerId: string;
  let credentialId: string;
  let oauthClientId: string;

  beforeEach(
    async ({
      makeOrganization,
      makeUser,
      makeMember,
      makeWorkloadIdentityProvider,
    }) => {
      organizationId = (await makeOrganization()).id;
      caller = await makeUser();
      await makeMember(caller.id, organizationId, { role: ADMIN_ROLE_NAME });
      providerId = (
        await makeWorkloadIdentityProvider(organizationId, {
          name: "Acme agents",
          issuer: ISSUER,
        })
      ).id;
      oauthClientId = (
        await ManagedOauthClientModel.create({
          organizationId,
          name: "partner agents",
          scopes: ["mcp"],
          authorId: caller.id,
        })
      ).oauthClient.id;
      const saved = await OauthClientFederatedCredentialModel.create({
        organizationId,
        oauthClientId,
        name: "acme",
        providerId,
        admits: "any_agent",
        audience: null,
        subject: null,
        claimConditions: {},
        maxAgents: 1000,
        createdBy: null,
      });
      if (!saved.ok) throw new Error(saved.conflict);
      credentialId = saved.credential.id;
      await admitAgent();

      app = createFastifyInstance();
      app.addHook("onRequest", async (request) => {
        request.user = caller;
        request.organizationId = organizationId;
        request.authMethod = "session";
      });
      registerAuditLogHook(app);
      await app.register(workloadIdentityProviderRoutes);
    },
  );

  afterEach(async () => {
    await app.close();
  });

  test("a rename keeps the agents its credentials admitted, and is audited", async () => {
    const renamed = await patch({ name: "Acme platform" });

    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json()).toMatchObject({
      name: "Acme platform",
      issuer: ISSUER,
      trustedBy: [{ kind: "oauthClient", id: oauthClientId }],
    });
    expect(
      await OauthClientFederatedCredentialModel.listAgents(credentialId),
    ).toHaveLength(1);

    await drainBackgroundWork();
    const { data } = await AuditLogModel.findPaginated({
      organizationId,
      resourceType: "workloadIdentityProvider",
      limit: 10,
      offset: 0,
    });
    expect(data[0]).toMatchObject({
      action: "workloadIdentityProvider.updated",
      before: { name: "Acme agents" },
      after: { name: "Acme platform" },
    });
  });

  test.each([
    { name: "a new issuer", body: { issuer: "https://acme.example" } },
    {
      name: "a new key source",
      body: {
        keySource: "jwks_url",
        jwksUrl: "https://keys.acme.example/jwks.json",
      },
    },
  ])("$name forgets the agents its credentials admitted", async ({ body }) => {
    const result = await patch(body);

    expect(result.statusCode, result.body).toBe(200);
    expect(
      await OauthClientFederatedCredentialModel.listAgents(credentialId),
    ).toEqual([]);
  });

  test("is judged by what it leaves: dropping the URL of a JWK Set URL source is refused", async () => {
    expect(
      (
        await patch({
          keySource: "jwks_url",
          jwksUrl: "https://keys.acme.example/jwks.json",
        })
      ).statusCode,
    ).toBe(200);

    expect((await patch({ jwksUrl: null })).statusCode).toBe(400);
  });

  test("answers 404 for a provider of another organization", async ({
    makeOrganization,
  }) => {
    organizationId = (await makeOrganization()).id;

    expect((await patch({ name: "mine" })).statusCode).toBe(404);
  });

  function patch(body: Record<string, unknown>) {
    return app.inject({
      method: "PATCH",
      url: `/api/workload-identity-providers/${providerId}`,
      payload: body,
    });
  }

  async function admitAgent() {
    const credential = await OauthClientFederatedCredentialModel.findById({
      id: credentialId,
      oauthClientId,
      organizationId,
    });
    const provider = await WorkloadIdentityProviderModel.findById({
      id: providerId,
      organizationId,
    });
    if (!credential || !provider) throw new Error("not saved");
    await OauthClientFederatedCredentialModel.recordAgent({
      credential,
      provider,
      subject: "agent/triage",
      nickname: null,
    });
  }
});
