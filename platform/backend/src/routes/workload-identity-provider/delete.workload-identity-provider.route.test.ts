// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { ADMIN_ROLE_NAME } from "@archestra/shared";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AuditLogModel from "@/models/audit-log";
import ServiceAccountFederatedCredentialModel from "@/models/service-account-federated-credential";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";
import { drainBackgroundWork } from "@/utils/background-work";
import workloadIdentityProviderRoutes from "./workload-identity-provider.routes";

describe("DELETE /api/workload-identity-providers/:id", () => {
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

  test("refuses a provider a credential still trusts, then deletes it once none does, and audits it", async ({
    makeWorkloadIdentityProvider,
    makeServiceAccount,
  }) => {
    const provider = await makeWorkloadIdentityProvider(organizationId);
    const account = await makeServiceAccount(organizationId);
    const credential = await ServiceAccountFederatedCredentialModel.create({
      organizationId,
      serviceAccountId: account.id,
      name: "infra",
      provider,
      audience: "https://archestra.example.com",
      subject: "repo:acme/infra:ref:refs/heads/main",
      claimConditions: {},
      createdBy: null,
    });

    const refused = await remove(provider.id);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toContain("still trust");

    await ServiceAccountFederatedCredentialModel.delete({
      id: credential.id,
      serviceAccountId: account.id,
      organizationId,
    });
    const deleted = await remove(provider.id);
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(deleted.json()).toEqual({ success: true });

    await drainBackgroundWork();
    const { data } = await AuditLogModel.findPaginated({
      organizationId,
      resourceType: "workloadIdentityProvider",
      limit: 10,
      offset: 0,
    });
    expect(data.map((row) => [row.action, row.outcome]).sort()).toEqual([
      ["workloadIdentityProvider.deleted", "failure"],
      ["workloadIdentityProvider.deleted", "success"],
    ]);
  });

  test("answers 404 for a provider of another organization", async ({
    makeOrganization,
    makeWorkloadIdentityProvider,
  }) => {
    const theirs = await makeWorkloadIdentityProvider(
      (await makeOrganization()).id,
    );

    expect((await remove(theirs.id)).statusCode).toBe(404);
  });

  function remove(id: string) {
    return app.inject({
      method: "DELETE",
      url: `/api/workload-identity-providers/${id}`,
    });
  }
});
