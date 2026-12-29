import {
  ADMIN_ROLE_NAME,
  MEMBER_ROLE_NAME,
  PLATFORM_ADMIN_ROLE_NAME,
  TOOL_RUN_COMMAND_SHORT_NAME,
} from "@archestra/shared";
import { ARCHESTRA_MCP_CATALOG_ID } from "@archestra/shared/archestra-mcp-server";
import type * as k8s from "@kubernetes/client-node";
import { eq } from "drizzle-orm";
import { beforeEach } from "vitest";
import { getAppSourceRef } from "@/app-version";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import mcpClient, { type TokenAuthContext } from "@/clients/mcp-client";
import config from "@/config";
import db, { schema } from "@/database";
import { enterpriseTier } from "@/enterprise-tier";
import { buildSandboxEgressPolicies } from "@/k8s/code-sandbox/network-policy";
import {
  AgentModel,
  AgentTeamModel,
  AgentToolModel,
  AgentVersionModel,
  EnvironmentModel,
  InternalMcpCatalogModel,
  McpServerModel,
  OrganizationModel,
  SreRuntimeModel,
  ToolModel,
} from "@/models";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { openappaBatteriesService } from "@/openappa/batteries";
import { openappaDeclarations } from "@/openappa/declarations";
import { assignToolToAgent } from "@/services/agent-tool-assignment";
import { filterToolsByCallerCatalogAccess } from "@/services/caller-catalog-access";
import { listEnvironments } from "@/services/environments/environment";
import { deleteEnvironmentAndReassign } from "@/services/environments/environment-api";
import { ResourcePermissions } from "@/services/resource-permissions";
import { renderSystemPrompt } from "@/templating";
import { describe, expect, test } from "@/test";
import {
  discoverTools,
  enableSre,
  SRE_SERVICE_ACCOUNT,
  seedAdmin,
  seedSreAgent,
  seedSreInstall,
} from "@/test/sre-agent";
import { agentOwner } from "@/types";
import {
  SRE_AGENT_ID,
  SRE_AGENT_TOOL_NAMES,
  SRE_CATALOG_ID,
  SRE_ENVIRONMENT_ID,
  SRE_LEGACY_SOURCE_CLONE,
  SRE_SERVER_NAME,
  SRE_SOURCE_CLONE,
} from "./definition";
import { sreAgentService } from "./index";

async function restrictSreToAdmins(organizationId: string): Promise<void> {
  for (const target of [
    { resource: "agent" as const, scope: SRE_AGENT_ID },
    { resource: "mcpRegistry" as const, scope: SRE_CATALOG_ID },
  ]) {
    const key = { organizationId, ...target };
    const policy = await ResourcePermissionPolicyModel.find(key);
    if (!policy) throw new Error("SRE object policy missing");
    await ResourcePermissionPolicyModel.replace({
      ...key,
      revision: policy.revision,
      grants: [
        {
          subject: { type: "role", id: ADMIN_ROLE_NAME },
          actions: ["read", "use"],
        },
      ],
    });
  }
}

describe("sreAgentService", () => {
  beforeEach(() => enableSre(["10.0.0.1/32"]));

  test("seeds one environment, catalog item, and org-wide install, idempotently", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const { organizationId, admin } = await seedSreInstall({
      makeOrganization,
      makeUser,
      makeMember,
    });
    await sreAgentService.seed();

    const environment = await EnvironmentModel.findById(SRE_ENVIRONMENT_ID);
    expect(environment).toMatchObject({
      organizationId,
      namespace: null,
      networkPolicy: {
        egressMode: "unrestricted",
        allowedDomains: [],
        allowedCidrs: ["10.0.0.1/32"],
      },
    });
    const catalog = await InternalMcpCatalogModel.findById(SRE_CATALOG_ID);
    expect(catalog).toMatchObject({
      organizationId,
      serverType: "local",
      environmentId: SRE_ENVIRONMENT_ID,
      localConfig: {
        serviceAccount: SRE_SERVICE_ACCOUNT,
        transportType: "streamable-http",
      },
    });
    const servers = await McpServerModel.findByCatalogId(SRE_CATALOG_ID);
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({ scope: "org", ownerId: admin.id });
  });

  test("the environment gets the built-in public-internet floor plus only the API server", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    await seedSreInstall({ makeOrganization, makeUser, makeMember });
    const environment = await EnvironmentModel.findById(SRE_ENVIRONMENT_ID);

    const [policy] = buildSandboxEgressPolicies({
      environmentId: SRE_ENVIRONMENT_ID,
      effectivePolicy: {
        source: "environment",
        policy: environment?.networkPolicy ?? null,
      },
    });
    const [builtIn] = buildSandboxEgressPolicies({
      environmentId: SRE_ENVIRONMENT_ID,
      effectivePolicy: { source: "built_in", policy: null },
    });

    const egress = (object: typeof policy) =>
      (object.object as k8s.V1NetworkPolicy).spec?.egress ?? [];
    expect(egress(policy)).toEqual([
      ...egress(builtIn),
      { to: [{ ipBlock: { cidr: "10.0.0.1/32" } }] },
    ]);
  });

  test("the environment keeps the organization's default egress and adds the API server", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const { organizationId } = await seedAdmin({
      makeOrganization,
      makeUser,
      makeMember,
    });
    const defaultPolicy = {
      egressMode: "restricted" as const,
      domainPreset: "package_managers" as const,
      allowedDomains: ["registry.npmjs.org"],
      allowedCidrs: ["203.0.113.0/24"],
    };
    await OrganizationModel.patch(organizationId, {
      defaultNetworkPolicy: defaultPolicy,
    });

    await sreAgentService.seed();

    expect(
      (await EnvironmentModel.findById(SRE_ENVIRONMENT_ID))?.networkPolicy,
    ).toEqual({
      ...defaultPolicy,
      allowedCidrs: ["203.0.113.0/24", "10.0.0.1/32"],
    });
  });

  test("re-applies the configured egress and service account on the next start", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    await seedSreInstall({ makeOrganization, makeUser, makeMember });

    config.sreAgent.apiServerCidrs = [];
    config.sreAgent.k8sServiceAccount = "other-account";
    await sreAgentService.seed();

    expect(
      (await EnvironmentModel.findById(SRE_ENVIRONMENT_ID))?.networkPolicy,
    ).toBeNull();
    expect(
      (await InternalMcpCatalogModel.findById(SRE_CATALOG_ID))?.localConfig
        ?.serviceAccount,
    ).toBe("other-account");
  });

  test("a catalog item or install an admin deleted stays deleted", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const { server } = await seedSreInstall({
      makeOrganization,
      makeUser,
      makeMember,
    });
    await McpServerModel.delete(server.id);

    await sreAgentService.seed();
    expect(await McpServerModel.findByCatalogId(SRE_CATALOG_ID)).toEqual([]);

    await InternalMcpCatalogModel.delete(SRE_CATALOG_ID);
    await sreAgentService.seed();
    expect(await InternalMcpCatalogModel.findById(SRE_CATALOG_ID)).toBeNull();
    expect(await SreRuntimeModel.findServerIds(SRE_CATALOG_ID)).toEqual([
      server.id,
    ]);
  });

  test("creates the agent only once every SRE tool is discovered, with exactly those tools", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const { organizationId, ensureAgent: ensure } = await seedSreInstall({
      makeOrganization,
      makeUser,
      makeMember,
    });

    await discoverTools(SRE_AGENT_TOOL_NAMES.slice(1));
    await ensure();
    expect(await SreRuntimeModel.findAgent(SRE_AGENT_ID)).toBeNull();

    const tools = await discoverTools([
      ...SRE_AGENT_TOOL_NAMES,
      "configuration_view",
      "nodes_top",
    ]);
    await ensure();
    await ensure();

    const agent = await AgentModel.findById(SRE_AGENT_ID);
    expect(agent).toMatchObject({
      organizationId,
      agentType: "agent",
      builtIn: true,
      environmentId: SRE_ENVIRONMENT_ID,
    });
    const required = new Set<string>(SRE_AGENT_TOOL_NAMES);
    const expectedToolIds = tools
      .filter((tool) => tool.rawName && required.has(tool.rawName))
      .map((tool) => tool.id)
      .sort();
    expect(
      (await AgentToolModel.findToolIdsByAgent(SRE_AGENT_ID)).sort(),
    ).toEqual(expectedToolIds);
  });

  test("the agent and catalog start Admin and Platform Admin only", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const { organizationId } = await seedSreAgent({
      makeOrganization,
      makeUser,
      makeMember,
    });
    const otherAdmin = await makeUser();
    await makeMember(otherAdmin.id, organizationId, { role: ADMIN_ROLE_NAME });
    const platformAdmin = await makeUser();
    await makeMember(platformAdmin.id, organizationId, {
      role: PLATFORM_ADMIN_ROLE_NAME,
    });
    const member = await makeUser();
    await makeMember(member.id, organizationId, { role: MEMBER_ROLE_NAME });

    for (const target of [
      { resource: "agent" as const, scope: SRE_AGENT_ID },
      { resource: "mcpRegistry" as const, scope: SRE_CATALOG_ID },
    ]) {
      expect(
        (
          await ResourcePermissionPolicyModel.find({
            organizationId,
            ...target,
          })
        )?.grants,
      ).toEqual([
        {
          subject: { type: "role", id: ADMIN_ROLE_NAME },
          actions: ["read", "use", "update", "delete", "manage-permissions"],
        },
        {
          subject: { type: "role", id: PLATFORM_ADMIN_ROLE_NAME },
          actions: ["read", "use", "update", "delete", "manage-permissions"],
        },
      ]);
    }

    const canUse = async (userId: string) => ({
      agent: await AgentTeamModel.userHasAgentAccess({
        userId,
        agentId: SRE_AGENT_ID,
        isAgentAdmin: false,
        action: "use",
      }),
      catalog: await ResourcePermissions.allows({
        userId,
        organizationId,
        resource: "mcpRegistry",
        scope: SRE_CATALOG_ID,
        action: "use",
      }),
      environment: await ResourcePermissions.allows({
        userId,
        organizationId,
        resource: "environment",
        scope: SRE_ENVIRONMENT_ID,
        action: "use",
      }),
    });

    expect(await canUse(otherAdmin.id)).toEqual({
      agent: true,
      catalog: true,
      environment: true,
    });
    expect(await canUse(platformAdmin.id)).toEqual({
      agent: true,
      catalog: true,
      environment: true,
    });
    expect(await canUse(member.id)).toEqual({
      agent: false,
      catalog: false,
      environment: false,
    });
  });

  test("the built-in SRE agent remains available to chat integrations and project defaults", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const { organizationId } = await seedSreAgent({
      makeOrganization,
      makeUser,
      makeMember,
    });
    const member = await makeUser();
    await makeMember(member.id, organizationId, { role: MEMBER_ROLE_NAME });

    // An admin can still opt a member in through the per-object grants.
    for (const target of [
      { resource: "agent" as const, scope: SRE_AGENT_ID },
      { resource: "mcpRegistry" as const, scope: SRE_CATALOG_ID },
    ]) {
      const key = { organizationId, ...target };
      const policy = await ResourcePermissionPolicyModel.find(key);
      if (!policy) throw new Error("SRE object policy missing");
      await ResourcePermissionPolicyModel.replace({
        ...key,
        revision: policy.revision,
        grants: [
          ...policy.grants,
          {
            subject: { type: "role", id: MEMBER_ROLE_NAME },
            actions: ["read", "use"],
          },
        ],
      });
    }

    expect(
      (await AgentModel.findAllInternalAgents()).map((agent) => agent.id),
    ).toContain(SRE_AGENT_ID);
    expect(
      (await AgentModel.findAllInternalAgentsIncludingPersonal(member.id)).map(
        (agent) => agent.id,
      ),
    ).toContain(SRE_AGENT_ID);
    for (const scope of [undefined, "org" as const]) {
      expect(
        (
          await AgentModel.findAllPaginated(
            { limit: 50, offset: 0 },
            undefined,
            { organizationId, agentType: "agent", scope },
            member.id,
            false,
          )
        ).data.map((agent) => agent.id),
      ).toContain(SRE_AGENT_ID);
    }

    expect(
      (
        await AgentModel.findUsableChatopsAgents({
          organizationId,
          userId: member.id,
          includePersonal: false,
        })
      ).map((agent) => agent.id),
    ).toContain(SRE_AGENT_ID);
    expect(
      await AgentModel.findPinnableProjectDefault({
        id: SRE_AGENT_ID,
        organizationId,
      }),
    ).toMatchObject({ id: SRE_AGENT_ID });
    expect(
      (await AgentModel.findSpawnTargets(organizationId)).map(
        (agent) => agent.id,
      ),
    ).toContain(SRE_AGENT_ID);
    const delegationTargets = async () =>
      (
        await AgentModel.findAccessibleDelegationTargets({
          userId: member.id,
          isAdmin: false,
          organizationId,
          excludeAgentId: crypto.randomUUID(),
          environmentId: SRE_ENVIRONMENT_ID,
        })
      ).map((agent) => agent.id);
    expect(await delegationTargets()).toContain(SRE_AGENT_ID);
    await restrictSreToAdmins(organizationId);
    expect(
      (
        await AgentModel.findUsableChatopsAgents({
          organizationId,
          userId: member.id,
          includePersonal: false,
        })
      ).map((agent) => agent.id),
    ).not.toContain(SRE_AGENT_ID);
    expect(await delegationTargets()).not.toContain(SRE_AGENT_ID);
  });

  test("a member who assigns a Kubernetes tool to their own agent can neither list nor call it", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
  }) => {
    const { organizationId, admin, server } = await seedSreAgent({
      makeOrganization,
      makeUser,
      makeMember,
    });
    await restrictSreToAdmins(organizationId);
    const member = await makeUser();
    await makeMember(member.id, organizationId, { role: MEMBER_ROLE_NAME });
    const [podsLog] = await discoverTools(["pods_log"]);
    // Outside the SRE environment, environment isolation already hides the
    // tool; inside it, the narrowed object grants still do.
    const ownAgent = await makeAgent({ organizationId, authorId: member.id });
    const sreEnvAgent = await makeAgent({
      organizationId,
      authorId: member.id,
      environmentId: SRE_ENVIRONMENT_ID,
    });
    for (const agent of [ownAgent, sreEnvAgent]) {
      expect(
        await assignToolToAgent({
          agentId: agent.id,
          toolId: podsLog.id,
          mcpServerId: server.id,
        }),
      ).toBeNull();
    }

    const listedFor = async (agentId: string, userId: string) =>
      (
        await filterToolsByCallerCatalogAccess(
          await ToolModel.getMcpToolsByAgent(agentId),
          { userId, organizationId },
        )
      ).map(({ id }) => id);
    expect(await listedFor(ownAgent.id, member.id)).toEqual([]);
    expect(await listedFor(sreEnvAgent.id, member.id)).toEqual([]);
    expect(await listedFor(sreEnvAgent.id, admin.id)).toEqual([podsLog.id]);

    for (const agent of [ownAgent, sreEnvAgent]) {
      const result = await mcpClient.executeToolCallForOwner(
        { id: "call_pods_log", name: podsLog.name, arguments: {} },
        agentOwner(agent.id),
        {
          tokenId: "member-session",
          teamId: null,
          isOrganizationToken: false,
          organizationId,
          userId: member.id,
        },
      );
      expect(result).toMatchObject({
        isError: true,
        _meta: { archestraError: { code: "unknown_tool" } },
      });
    }
  });

  test.for([
    { caller: "platform admin", canUseSre: false },
    { caller: "service account", canUseSre: false },
    { caller: "custom role with both grants", canUseSre: true },
    { caller: "admin", canUseSre: true },
  ] as const)(
    "the Kubernetes tools follow catalog grants: $caller",
    async (
      { caller, canUseSre },
      {
        makeOrganization,
        makeUser,
        makeMember,
        makeAgent,
        makeCustomRole,
        makeServiceAccount,
      },
    ) => {
      const { organizationId, admin, server } = await seedSreAgent({
        makeOrganization,
        makeUser,
        makeMember,
      });
      await restrictSreToAdmins(organizationId);
      const [podsLog] = await discoverTools(["pods_log"]);
      const agent = await makeAgent({
        organizationId,
        authorId: admin.id,
        environmentId: SRE_ENVIRONMENT_ID,
      });
      await AgentToolModel.create(agent.id, podsLog.id, {
        mcpServerId: server.id,
      });

      const callerAuth = async (): Promise<{
        userId: string;
        tokenAuth: TokenAuthContext;
      }> => {
        const base = {
          tokenId: "caller",
          teamId: null,
          isOrganizationToken: false,
          organizationId,
        };
        switch (caller) {
          case "admin":
            return {
              userId: admin.id,
              tokenAuth: { ...base, userId: admin.id },
            };
          case "service account": {
            const account = await makeServiceAccount(organizationId);
            return {
              userId: serviceAccountUserId(account.id),
              tokenAuth: { ...base, serviceAccountId: account.id },
            };
          }
          case "platform admin":
          case "custom role with both grants": {
            const user = await makeUser();
            const custom =
              caller === "platform admin"
                ? null
                : await makeCustomRole(organizationId, { permission: {} });
            const role = custom?.role ?? PLATFORM_ADMIN_ROLE_NAME;
            await makeMember(user.id, organizationId, { role });
            if (custom) {
              for (const target of [
                { resource: "agent" as const, scope: SRE_AGENT_ID },
                { resource: "mcpRegistry" as const, scope: SRE_CATALOG_ID },
              ]) {
                const key = { organizationId, ...target };
                const policy = await ResourcePermissionPolicyModel.find(key);
                if (!policy) throw new Error("SRE object policy missing");
                await ResourcePermissionPolicyModel.replace({
                  ...key,
                  revision: policy.revision,
                  grants: [
                    ...policy.grants,
                    {
                      subject: { type: "role", id: custom.id },
                      actions: ["read", "use"],
                    },
                  ],
                });
              }
            }
            return { userId: user.id, tokenAuth: { ...base, userId: user.id } };
          }
        }
      };
      const { userId, tokenAuth } = await callerAuth();

      const listed = await filterToolsByCallerCatalogAccess(
        await ToolModel.getMcpToolsByAgent(agent.id),
        { userId, organizationId },
      );
      expect(listed.map(({ id }) => id)).toEqual(canUseSre ? [podsLog.id] : []);
      const result = await mcpClient.executeToolCallForOwner(
        { id: "call_pods_log", name: podsLog.name, arguments: {} },
        agentOwner(agent.id),
        tokenAuth,
      );
      // With the catalog grant the call is dispatched and fails only because the test
      // runs no server; without it the catalog gate refuses it after validation
      // resolved the tool, which logs the call under the server's name.
      expect(result._meta?.archestraError).toMatchObject(
        canUseSre ? { type: "generic" } : { code: "unknown_tool" },
      );
      const [logged] = await db
        .select({ mcpServerName: schema.mcpToolCallsTable.mcpServerName })
        .from(schema.mcpToolCallsTable)
        .where(eq(schema.mcpToolCallsTable.agentId, agent.id));
      expect(logged.mcpServerName).toBe(SRE_SERVER_NAME);
    },
  );

  test("version 1 of the agent already has its tools", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const { organizationId } = await seedSreAgent({
      makeOrganization,
      makeUser,
      makeMember,
    });

    const version = await AgentVersionModel.findByAgentAndVersion({
      agentId: SRE_AGENT_ID,
      version: 1,
      organizationId,
    });
    expect(version?.snapshot.tools).toHaveLength(SRE_AGENT_TOOL_NAMES.length);
  });

  test("an agent an interrupted run left without tools gets them; an admin removing all of them later stays", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const {
      organizationId,
      admin,
      ensureAgent: ensure,
    } = await seedSreInstall({
      makeOrganization,
      makeUser,
      makeMember,
    });
    const tools = await discoverTools(SRE_AGENT_TOOL_NAMES);
    await AgentModel.create(
      {
        id: SRE_AGENT_ID,
        organizationId,
        name: "SRE",
        agentType: "agent",
      },
      admin.id,
      { skipCreationDefaultTools: true, deferInitialVersionFork: true },
    );

    await ensure();
    expect(await AgentToolModel.findToolIdsByAgent(SRE_AGENT_ID)).toHaveLength(
      SRE_AGENT_TOOL_NAMES.length,
    );

    for (const { id } of tools) {
      await AgentToolModel.delete({ agentId: SRE_AGENT_ID, toolId: id });
    }
    await ensure();
    expect(await AgentToolModel.findToolIdsByAgent(SRE_AGENT_ID)).toEqual([]);
  });

  test("no agent is created for an install uninstalled during discovery", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const { server, ensureAgent } = await seedSreInstall({
      makeOrganization,
      makeUser,
      makeMember,
    });
    await discoverTools(SRE_AGENT_TOOL_NAMES);
    await McpServerModel.delete(server.id);

    await ensureAgent();

    expect(await SreRuntimeModel.findAgent(SRE_AGENT_ID)).toBeNull();
  });

  test("a catalog item left without any install by an interrupted run gets one", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const { server } = await seedSreInstall({
      makeOrganization,
      makeUser,
      makeMember,
    });
    await McpServerModel.hardDelete(server.id);

    await sreAgentService.seed();

    const servers = await McpServerModel.findByCatalogId(SRE_CATALOG_ID);
    expect(servers).toHaveLength(1);
    expect(servers[0].id).not.toBe(server.id);
  });

  test("an agent an admin deleted is not created again", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const { ensureAgent } = await seedSreAgent({
      makeOrganization,
      makeUser,
      makeMember,
    });
    await AgentModel.delete(SRE_AGENT_ID);

    await ensureAgent();

    expect(await AgentModel.findById(SRE_AGENT_ID)).toBeNull();
    expect(
      (await SreRuntimeModel.findAgent(SRE_AGENT_ID))?.deletedAt,
    ).toBeInstanceOf(Date);
  });

  test("the SRE environment is built in and can't be deleted, so nothing moves", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const { organizationId, admin } = await seedSreAgent({
      makeOrganization,
      makeUser,
      makeMember,
    });

    const { environments } = await listEnvironments({
      organizationId,
      userId: admin.id,
    });
    expect(
      environments.find((environment) => environment.id === SRE_ENVIRONMENT_ID)
        ?.builtIn,
    ).toBe(true);
    await expect(
      deleteEnvironmentAndReassign({
        id: SRE_ENVIRONMENT_ID,
        organizationId,
        userId: admin.id,
        targetEnvironmentId: null,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(await EnvironmentModel.findById(SRE_ENVIRONMENT_ID)).not.toBeNull();
    expect(
      (await InternalMcpCatalogModel.findById(SRE_CATALOG_ID))?.environmentId,
    ).toBe(SRE_ENVIRONMENT_ID);
    expect((await AgentModel.findById(SRE_AGENT_ID))?.environmentId).toBe(
      SRE_ENVIRONMENT_ID,
    );
  });

  test("an SRE environment deleted before that was refused comes back on the next start, with its server and agent", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const { organizationId } = await seedSreAgent({
      makeOrganization,
      makeUser,
      makeMember,
    });
    // What the old delete left: both moved to the Default environment.
    await db
      .update(schema.internalMcpCatalogTable)
      .set({ environmentId: null })
      .where(eq(schema.internalMcpCatalogTable.id, SRE_CATALOG_ID));
    await db
      .update(schema.agentsTable)
      .set({ environmentId: null })
      .where(eq(schema.agentsTable.id, SRE_AGENT_ID));
    await EnvironmentModel.delete(SRE_ENVIRONMENT_ID, organizationId);

    await sreAgentService.seed();

    expect(await EnvironmentModel.findById(SRE_ENVIRONMENT_ID)).toMatchObject({
      organizationId,
      networkPolicy: { allowedCidrs: ["10.0.0.1/32"] },
    });
    expect(
      (await InternalMcpCatalogModel.findById(SRE_CATALOG_ID))?.environmentId,
    ).toBe(SRE_ENVIRONMENT_ID);
    expect((await AgentModel.findById(SRE_AGENT_ID))?.environmentId).toBe(
      SRE_ENVIRONMENT_ID,
    );
  });

  test("turning the feature off removes what it seeded, and turning it on seeds again", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const { server } = await seedSreAgent({
      makeOrganization,
      makeUser,
      makeMember,
    });

    config.sreAgent.enabled = false;
    await sreAgentService.seed();

    expect(await SreRuntimeModel.findCatalog(SRE_CATALOG_ID)).toBeNull();
    expect(await SreRuntimeModel.findServerIds(SRE_CATALOG_ID)).toEqual([]);
    expect(await McpServerModel.findById(server.id)).toBeNull();
    expect(await SreRuntimeModel.findAgent(SRE_AGENT_ID)).toBeNull();
    expect(await EnvironmentModel.findById(SRE_ENVIRONMENT_ID)).toBeNull();

    config.sreAgent.enabled = true;
    await sreAgentService.seed();

    expect(
      await InternalMcpCatalogModel.findById(SRE_CATALOG_ID),
    ).not.toBeNull();
    expect(await McpServerModel.findByCatalogId(SRE_CATALOG_ID)).toHaveLength(
      1,
    );
    expect(await EnvironmentModel.findById(SRE_ENVIRONMENT_ID)).not.toBeNull();
  });

  test("the Docker backend leaves what Kubernetes seeded as it is, even with the feature off", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const { server } = await seedSreAgent({
      makeOrganization,
      makeUser,
      makeMember,
    });

    config.orchestrator.dockerEnabled = true;
    config.sreAgent.enabled = false;
    try {
      await sreAgentService.seed();
      await sreAgentService.finalize();
    } finally {
      config.orchestrator.dockerEnabled = false;
    }

    expect(await McpServerModel.findById(server.id)).not.toBeNull();
    expect(await SreRuntimeModel.findAgent(SRE_AGENT_ID)).not.toBeNull();
  });

  test("with OpenAPPA on, governs the SRE tools with the kubernetes battery when it is bundled", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    config.openappa.enabled = true;
    const { organizationId } = await seedSreAgent({
      makeOrganization,
      makeUser,
      makeMember,
    });
    expect(enterpriseTier.isOpenappaActive()).toBe(true);

    expect(await AgentModel.findById(SRE_AGENT_ID)).not.toBeNull();
    const bundled = (await openappaDeclarations.bundledBatteries()).some(
      (battery) => battery.name === "kubernetes",
    );
    const battery = (
      await openappaBatteriesService.batteriesForCatalogs({
        organizationId,
        catalogIds: [SRE_CATALOG_ID],
      })
    ).get(SRE_CATALOG_ID);
    if (bundled) {
      expect(battery).toMatchObject({ battery: "kubernetes" });
      expect(battery?.status).not.toBe("available");
    } else {
      expect(battery).toBeUndefined();
    }
  });

  test.for([true, false])(
    "with the code runtime on: %s, the agent can read the running version's source",
    async (sandbox, { makeOrganization, makeUser, makeMember }) => {
      config.skillsSandbox.enabled = sandbox;
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      await seedSreAgent({ makeOrganization, makeUser, makeMember });

      const assigned = (await ToolModel.getMcpToolsByAgent(SRE_AGENT_ID)).map(
        ({ name }) => name,
      );
      expect(
        assigned.includes(
          archestraMcpBranding.getToolName(TOOL_RUN_COMMAND_SHORT_NAME),
        ),
      ).toBe(sandbox);
      const agent = await AgentModel.findById(SRE_AGENT_ID);
      const rendered = renderSystemPrompt(agent?.systemPrompt ?? null, {
        user: { name: "", email: "", role: "", teams: [] },
      });
      expect(rendered).not.toContain("{{");
      expect(rendered?.includes(` origin ${getAppSourceRef()} `)).toBe(sandbox);
    },
  );

  test("an early install's source clone is upgraded, keeping the admin's other edits", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    await seedSreAgent({ makeOrganization, makeUser, makeMember });
    await AgentModel.update(SRE_AGENT_ID, {
      systemPrompt: `Admin intro.\n${SRE_LEGACY_SOURCE_CLONE}\nAdmin outro.`,
    });

    await sreAgentService.seed();

    expect((await SreRuntimeModel.findAgent(SRE_AGENT_ID))?.systemPrompt).toBe(
      `Admin intro.\n${SRE_SOURCE_CLONE}\nAdmin outro.`,
    );
  });

  test("upgrading the source clone of an agent an interrupted run left without tools still lets it get them", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const {
      organizationId,
      admin,
      ensureAgent: ensure,
    } = await seedSreInstall({
      makeOrganization,
      makeUser,
      makeMember,
    });
    await discoverTools(SRE_AGENT_TOOL_NAMES);
    await AgentModel.create(
      {
        id: SRE_AGENT_ID,
        organizationId,
        name: "SRE",
        agentType: "agent",
        systemPrompt: SRE_LEGACY_SOURCE_CLONE,
      },
      admin.id,
      { skipCreationDefaultTools: true, deferInitialVersionFork: true },
    );
    const policyBefore = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "agent",
      scope: SRE_AGENT_ID,
    });

    await sreAgentService.seed();
    await ensure();

    expect(await AgentModel.findById(SRE_AGENT_ID)).toMatchObject({
      id: SRE_AGENT_ID,
      builtIn: true,
    });
    expect(
      await ResourcePermissionPolicyModel.find({
        organizationId,
        resource: "agent",
        scope: SRE_AGENT_ID,
      }),
    ).toEqual(policyBefore);
    expect((await SreRuntimeModel.findAgent(SRE_AGENT_ID))?.systemPrompt).toBe(
      SRE_SOURCE_CLONE,
    );
    expect(await AgentToolModel.findToolIdsByAgent(SRE_AGENT_ID)).toHaveLength(
      SRE_AGENT_TOOL_NAMES.length,
    );
  });

  test("does not seed without a service account", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    await seedAdmin({ makeOrganization, makeUser, makeMember });
    config.sreAgent.k8sServiceAccount = undefined;

    await sreAgentService.seed();

    expect(await SreRuntimeModel.findCatalog(SRE_CATALOG_ID)).toBeNull();
    expect(await EnvironmentModel.findById(SRE_ENVIRONMENT_ID)).toBeNull();
  });
});
