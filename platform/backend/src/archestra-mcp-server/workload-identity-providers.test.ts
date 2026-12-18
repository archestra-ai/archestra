// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import config from "@/config";
import { enterpriseTier } from "@/enterprise-tier";
import AuditLogModel from "@/models/audit-log";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import OauthClientWorkloadIdentityProviderModel from "@/models/oauth-client-workload-identity-provider";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { drainBackgroundWork } from "@/utils/background-work";
import { type ArchestraContext, executeArchestraTool } from ".";

const call = (
  tool: string,
  args: Record<string, unknown>,
  context: ArchestraContext,
) =>
  executeArchestraTool(
    `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${tool}`,
    args,
    context,
  );

/** As enterprise-tier.test.ts sets it: the env flag is read-only config. */
function setLicensed(value: boolean) {
  Object.defineProperty(config.enterpriseFeatures, "core", {
    value,
    writable: true,
    configurable: true,
  });
}

const PROVIDER = {
  name: "Acme agents",
  issuer: "https://acme.agents.platform.example",
  keySource: "issuer_metadata",
};

describe("workload identity provider tools", () => {
  let organizationId: string;
  let authorContext: ArchestraContext;
  let otherContext: ArchestraContext;
  let oauthClientId: string;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    const org = await makeOrganization();
    organizationId = org.id;
    const author = await makeUser();
    const other = await makeUser();
    await makeMember(author.id, org.id, { role: "member" });
    await makeMember(other.id, org.id, { role: "member" });
    const agent = await makeAgent({ organizationId: org.id });
    const base = {
      agent: { id: agent.id, name: agent.name },
      organizationId: org.id,
    };
    authorContext = { ...base, userId: author.id };
    otherContext = { ...base, userId: other.id };
    oauthClientId = (
      await ManagedOauthClientModel.create({
        organizationId,
        authorId: author.id,
        name: "partner agents",
        scopes: ["mcp"],
      })
    ).oauthClient.id;
  });

  const licensed = config.enterpriseFeatures.core;
  afterEach(() => {
    setLicensed(licensed);
    enterpriseTier.setUserCountForTesting(0);
  });

  test("the client's author trusts a provider, sees and removes its agent, changes and deletes it, and each write is audited", async () => {
    const created = await call(
      "create_workload_identity_provider",
      { id: oauthClientId, provider: PROVIDER },
      authorContext,
    );
    expect(created.isError, JSON.stringify(created.content)).toBe(false);
    expect(created.structuredContent).toMatchObject({
      ...PROVIDER,
      oauthClientId,
      agentCount: 0,
    });
    const providerId = String(created.structuredContent?.id);

    expect(
      (
        await call(
          "list_workload_identity_providers",
          { id: oauthClientId },
          authorContext,
        )
      ).structuredContent,
    ).toMatchObject({ providers: [{ id: providerId, name: "Acme agents" }] });

    const row = await OauthClientWorkloadIdentityProviderModel.findById({
      id: providerId,
      oauthClientId,
      organizationId,
    });
    if (!row) throw new Error("provider not saved");
    const agentId = await OauthClientWorkloadIdentityProviderModel.recordAgent({
      provider: row,
      subject: "agent/ticket-triage",
      nickname: "Triage",
    });
    expect(
      (
        await call(
          "list_workload_agents",
          { id: oauthClientId, providerId },
          authorContext,
        )
      ).structuredContent,
    ).toMatchObject({
      agents: [
        { id: agentId, subject: "agent/ticket-triage", nickname: "Triage" },
      ],
    });
    expect(
      (
        await call(
          "remove_workload_agent",
          { id: oauthClientId, providerId, agentId },
          authorContext,
        )
      ).structuredContent,
    ).toEqual({ success: true, id: agentId });

    const renamed = await call(
      "update_workload_identity_provider",
      { id: oauthClientId, providerId, provider: { name: "Acme platform" } },
      authorContext,
    );
    expect(renamed.structuredContent).toMatchObject({
      id: providerId,
      name: "Acme platform",
      issuer: PROVIDER.issuer,
    });
    expect(
      (
        await call(
          "delete_workload_identity_provider",
          { id: oauthClientId, providerId },
          authorContext,
        )
      ).structuredContent,
    ).toEqual({ success: true, id: providerId });

    await drainBackgroundWork();
    const { data: audits } = await AuditLogModel.findPaginated({
      organizationId,
      limit: 50,
      offset: 0,
    });
    expect(
      audits
        .filter((audit) => audit.resourceId === providerId)
        .map((audit) => audit.action)
        .sort(),
    ).toEqual([
      "oauthClientWorkloadIdentityProvider.agent_removed",
      "oauthClientWorkloadIdentityProvider.created",
      "oauthClientWorkloadIdentityProvider.deleted",
      "oauthClientWorkloadIdentityProvider.updated",
    ]);
  });

  test("the service's refusals reach the agent: a provider on a client that signs users in", async () => {
    const userClientId = (
      await ManagedOauthClientModel.create({
        organizationId,
        authorId: String(authorContext.userId),
        name: "web app",
        scopes: ["mcp"],
        grantType: "authorization_code",
        redirectUris: ["https://app.example.com/callback"],
      })
    ).oauthClient.id;

    const refused = await call(
      "create_workload_identity_provider",
      { id: userClientId, provider: PROVIDER },
      authorContext,
    );
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain(
      "Only an OAuth client that signs in as itself",
    );
  });

  test("another member can neither see nor change the client's providers", async () => {
    const providerId = String(
      (
        await call(
          "create_workload_identity_provider",
          { id: oauthClientId, provider: PROVIDER },
          authorContext,
        )
      ).structuredContent?.id,
    );

    for (const [tool, args] of [
      ["list_workload_identity_providers", { id: oauthClientId }],
      [
        "create_workload_identity_provider",
        {
          id: oauthClientId,
          provider: { ...PROVIDER, name: "Other", issuer: "https://x.example" },
        },
      ],
      [
        "update_workload_identity_provider",
        { id: oauthClientId, providerId, provider: { name: "taken" } },
      ],
      ["delete_workload_identity_provider", { id: oauthClientId, providerId }],
      ["list_workload_agents", { id: oauthClientId, providerId }],
    ] as const) {
      expect((await call(tool, args, otherContext)).isError, tool).toBe(true);
    }
    expect(
      await OauthClientWorkloadIdentityProviderModel.listForOauthClient({
        oauthClientId,
        organizationId,
      }),
    ).toMatchObject([{ id: providerId, name: "Acme agents" }]);
  });

  test("without an enterprise license the tools refuse, as the routes do", async () => {
    // No license, and a team too large for the small-team allowance.
    setLicensed(false);
    enterpriseTier.setUserCountForTesting(30);

    const refused = await call(
      "list_workload_identity_providers",
      { id: oauthClientId },
      authorContext,
    );
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain(
      "Workload identity federation is an enterprise feature",
    );
  });
});
