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
import OauthClientFederatedCredentialModel from "@/models/oauth-client-federated-credential";
import WorkloadIdentityProviderModel from "@/models/workload-identity-provider";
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

describe("workload identity tools", () => {
  let organizationId: string;
  let adminContext: ArchestraContext;
  let memberContext: ArchestraContext;
  let oauthClientId: string;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    const org = await makeOrganization();
    organizationId = org.id;
    const admin = await makeUser();
    const member = await makeUser();
    await makeMember(admin.id, org.id, { role: "admin" });
    await makeMember(member.id, org.id, { role: "member" });
    const agent = await makeAgent({ organizationId: org.id });
    const base = {
      agent: { id: agent.id, name: agent.name },
      organizationId: org.id,
    };
    adminContext = { ...base, userId: admin.id };
    memberContext = { ...base, userId: member.id };
    oauthClientId = (
      await ManagedOauthClientModel.create({
        organizationId,
        authorId: admin.id,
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

  test("an admin adds a provider, admits its agents to a client, removes an agent, and each write is audited", async () => {
    const created = await call(
      "create_workload_identity_provider",
      { provider: PROVIDER },
      adminContext,
    );
    expect(created.isError, JSON.stringify(created.content)).toBe(false);
    expect(created.structuredContent).toMatchObject({
      ...PROVIDER,
      trustedBy: [],
    });
    const providerId = String(created.structuredContent?.id);

    const credential = await call(
      "create_federated_credential",
      {
        oauthClientId,
        credential: { name: "Acme", providerId, admits: "any_agent" },
      },
      adminContext,
    );
    expect(credential.isError, JSON.stringify(credential.content)).toBe(false);
    expect(credential.structuredContent).toMatchObject({
      providerId,
      issuer: PROVIDER.issuer,
      admits: "any_agent",
      audience: null,
      subject: null,
      maxAgents: 1000,
      agentCount: 0,
    });
    const credentialId = String(credential.structuredContent?.id);

    expect(
      (await call("list_workload_identity_providers", {}, adminContext))
        .structuredContent,
    ).toMatchObject({
      providers: [
        {
          id: providerId,
          trustedBy: [
            { kind: "oauthClient", id: oauthClientId, name: "partner agents" },
          ],
        },
      ],
    });

    const row = await OauthClientFederatedCredentialModel.findById({
      id: credentialId,
      oauthClientId,
      organizationId,
    });
    const provider = await WorkloadIdentityProviderModel.findById({
      id: providerId,
      organizationId,
    });
    if (!row || !provider) throw new Error("not saved");
    const agentId = await OauthClientFederatedCredentialModel.recordAgent({
      credential: row,
      provider,
      subject: "agent/ticket-triage",
      nickname: "Triage",
    });
    expect(
      (
        await call(
          "list_workload_agents",
          { oauthClientId, credentialId },
          adminContext,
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
          { oauthClientId, credentialId, agentId },
          adminContext,
        )
      ).structuredContent,
    ).toEqual({ success: true, id: agentId });

    expect(
      (
        await call(
          "update_federated_credential",
          {
            oauthClientId,
            credentialId,
            credential: { name: "Acme platform" },
          },
          adminContext,
        )
      ).structuredContent,
    ).toMatchObject({ id: credentialId, name: "Acme platform" });

    const inUse = await call(
      "delete_workload_identity_provider",
      { id: providerId },
      adminContext,
    );
    expect(inUse.isError).toBe(true);
    expect(JSON.stringify(inUse.content)).toContain("still trust");

    expect(
      (
        await call(
          "delete_federated_credential",
          { oauthClientId, credentialId },
          adminContext,
        )
      ).structuredContent,
    ).toEqual({ success: true, id: credentialId });
    expect(
      (
        await call(
          "update_workload_identity_provider",
          { id: providerId, provider: { name: "Acme platform" } },
          adminContext,
        )
      ).structuredContent,
    ).toMatchObject({ id: providerId, name: "Acme platform" });
    expect(
      (
        await call(
          "delete_workload_identity_provider",
          { id: providerId },
          adminContext,
        )
      ).structuredContent,
    ).toEqual({ success: true, id: providerId });

    expect(await auditActions(providerId)).toEqual([
      "workloadIdentityProvider.created success",
      "workloadIdentityProvider.deleted failure",
      "workloadIdentityProvider.deleted success",
      "workloadIdentityProvider.updated success",
    ]);
    expect(await auditActions(credentialId)).toEqual([
      "oauthClientFederatedCredential.agent_removed success",
      "oauthClientFederatedCredential.created success",
      "oauthClientFederatedCredential.deleted success",
      "oauthClientFederatedCredential.updated success",
    ]);
  });

  test("a service account's credential named by issuer adds the organization's provider for it", async ({
    makeServiceAccount,
  }) => {
    const account = await makeServiceAccount(organizationId);

    const created = await call(
      "create_federated_credential",
      {
        serviceAccountId: account.id,
        credential: {
          name: "infra main",
          issuer: "https://token.actions.githubusercontent.com",
          audience: "https://archestra.example.com",
          subject: "repo:acme/infra:ref:refs/heads/main",
        },
      },
      adminContext,
    );
    expect(created.isError, JSON.stringify(created.content)).toBe(false);

    const [provider] = await WorkloadIdentityProviderModel.list(organizationId);
    expect(provider).toMatchObject({
      name: "token.actions.githubusercontent.com",
      issuer: "https://token.actions.githubusercontent.com",
      keySource: "issuer_metadata",
      trustedBy: [{ kind: "serviceAccount", id: account.id }],
    });
    expect(created.structuredContent).toMatchObject({
      serviceAccountId: account.id,
      providerId: provider.id,
    });
    expect(await auditActions(String(created.structuredContent?.id))).toEqual([
      "serviceAccountFederatedCredential.created success",
    ]);

    const anyAgent = await call(
      "create_federated_credential",
      {
        serviceAccountId: account.id,
        credential: {
          name: "agents",
          providerId: provider.id,
          admits: "any_agent",
        },
      },
      adminContext,
    );
    expect(anyAgent.isError).toBe(true);
    expect(JSON.stringify(anyAgent.content)).toContain(
      "apply only to OAuth clients",
    );
  });

  test("the service's refusals reach the agent", async () => {
    const userClientId = (
      await ManagedOauthClientModel.create({
        organizationId,
        authorId: String(adminContext.userId),
        name: "web app",
        scopes: ["mcp"],
        grantType: "authorization_code",
        redirectUris: ["https://app.example.com/callback"],
      })
    ).oauthClient.id;

    const onUserClient = await call(
      "create_federated_credential",
      {
        oauthClientId: userClientId,
        credential: { name: "Acme", issuer: PROVIDER.issuer },
      },
      adminContext,
    );
    expect(JSON.stringify(onUserClient.content)).toContain(
      "Only an OAuth client that signs in as itself",
    );

    for (const owner of [
      {},
      { oauthClientId, serviceAccountId: crypto.randomUUID() },
    ]) {
      const refused = await call(
        "list_federated_credentials",
        owner,
        adminContext,
      );
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain(
        "Send serviceAccountId or oauthClientId",
      );
    }
  });

  test("a member may not add a provider, nor read another's client's credentials", async () => {
    const refused = await call(
      "create_workload_identity_provider",
      { provider: PROVIDER },
      memberContext,
    );
    expect(refused.isError).toBe(true);
    expect(
      (
        await call(
          "list_federated_credentials",
          { oauthClientId },
          memberContext,
        )
      ).isError,
    ).toBe(true);
    expect(await WorkloadIdentityProviderModel.list(organizationId)).toEqual(
      [],
    );
  });

  test("without an enterprise license the tools refuse, as the routes do", async () => {
    // No license, and a team too large for the small-team allowance.
    setLicensed(false);
    enterpriseTier.setUserCountForTesting(30);

    const refused = await call(
      "list_workload_identity_providers",
      {},
      adminContext,
    );
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain(
      "Workload identity federation is an enterprise feature",
    );
  });

  async function auditActions(resourceId: string) {
    await drainBackgroundWork();
    const { data } = await AuditLogModel.findPaginated({
      organizationId,
      limit: 50,
      offset: 0,
    });
    return data
      .filter((audit) => audit.resourceId === resourceId)
      .map((audit) => `${audit.action} ${audit.outcome}`)
      .sort();
  }
});
