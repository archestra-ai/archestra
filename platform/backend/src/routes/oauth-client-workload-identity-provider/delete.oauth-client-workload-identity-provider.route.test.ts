// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { ADMIN_ROLE_NAME } from "@archestra/shared";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AuditLogModel from "@/models/audit-log";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import OauthClientWorkloadIdentityProviderModel from "@/models/oauth-client-workload-identity-provider";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";
import { drainBackgroundWork } from "@/utils/background-work";
import oauthClientWorkloadIdentityProviderRoutes from "./oauth-client-workload-identity-provider.routes";

describe("DELETE /api/oauth-clients/:id/workload-identity-providers/:providerId and its agents", () => {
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

  let providerId: string;
  let agentId: string;

  beforeEach(async () => {
    const created = await app.inject({
      method: "POST",
      url: base(),
      payload: {
        name: "Acme agents",
        issuer: "https://acme.agents.platform.example",
        keySource: "issuer_metadata",
      },
    });
    providerId = created.json().id;
    const provider = await OauthClientWorkloadIdentityProviderModel.findById({
      id: providerId,
      oauthClientId,
      organizationId,
    });
    if (!provider) throw new Error("provider not found");
    agentId = await OauthClientWorkloadIdentityProviderModel.recordAgent({
      provider,
      subject: "agent/1",
      nickname: "Triage",
    });
  });

  test("lists the agents a provider introduced", async () => {
    const result = await app.inject({
      method: "GET",
      url: `${base()}/${providerId}/agents`,
    });

    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject([
      { id: agentId, subject: "agent/1", nickname: "Triage" },
    ]);
  });

  test("forgets one agent, and audits it on the provider", async () => {
    const result = await app.inject({
      method: "DELETE",
      url: `${base()}/${providerId}/agents/${agentId}`,
    });

    expect(result.statusCode, result.body).toBe(200);
    expect(
      await OauthClientWorkloadIdentityProviderModel.listAgents(providerId),
    ).toEqual([]);
    await drainBackgroundWork();
    const { data } = await AuditLogModel.findPaginated({
      organizationId,
      action: "oauthClientWorkloadIdentityProvider.agent_removed",
      limit: 10,
      offset: 0,
    });
    expect(data).toMatchObject([{ resourceId: providerId }]);
  });

  test("answers 404 for an agent of another provider", async () => {
    const other = await app.inject({
      method: "POST",
      url: base(),
      payload: {
        name: "Other agents",
        issuer: "https://other.platform.example",
        keySource: "issuer_metadata",
      },
    });

    const result = await app.inject({
      method: "DELETE",
      url: `${base()}/${other.json().id}/agents/${agentId}`,
    });

    expect(result.statusCode).toBe(404);
    expect(
      await OauthClientWorkloadIdentityProviderModel.listAgents(providerId),
    ).toHaveLength(1);
  });

  test("deletes the provider with its agents, and answers 404 the second time", async () => {
    const first = await app.inject({
      method: "DELETE",
      url: `${base()}/${providerId}`,
    });
    const second = await app.inject({
      method: "DELETE",
      url: `${base()}/${providerId}`,
    });

    expect(first.statusCode, first.body).toBe(200);
    expect(second.statusCode).toBe(404);
    expect(
      await OauthClientWorkloadIdentityProviderModel.listAgents(providerId),
    ).toEqual([]);
  });

  function base() {
    return `/api/oauth-clients/${oauthClientId}/workload-identity-providers`;
  }
});
