import {
  A2A_OAUTH_SCOPE,
  ADMIN_ROLE_NAME,
  ARCHESTRA_MCP_CATALOG_ID,
  MCP_OAUTH_CLIENT_REFERENCE_PREFIX,
  MEMBER_ROLE_NAME,
  PLATFORM_ADMIN_ROLE_NAME,
  TOOL_SEARCH_TOOLS_FULL_NAME,
} from "@archestra/shared";
import { eq } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { beforeEach, vi } from "vitest";
import { executeA2AMessage } from "@/agents/a2a-executor";
import { executeArchestraTool } from "@/archestra-mcp-server";
import { canUseAgent, mayUseCatalog } from "@/auth/permission-gated";
import config from "@/config";
import db, { schema } from "@/database";
import { createFastifyInstance } from "@/fastify-instance";
import {
  AgentModel,
  AgentToolModel,
  McpOauthClientModel,
  OAuthAccessTokenModel,
  ToolModel,
} from "@/models";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import TeamModel from "@/models/team";
import agentRoutes from "@/routes/agent";
import agentToolRoutes from "@/routes/agent-tool";
import chatRoutes from "@/routes/chat/routes";
import internalMcpCatalogRoutes from "@/routes/internal-mcp-catalog";
import { validateMCPGatewayToken } from "@/routes/mcp-gateway/utils";
import mcpServerRoutes from "@/routes/mcp-server";
import oauthClientsRoutes from "@/routes/oauth-client/oauth-client.routes";
import toolRoutes from "@/routes/tool";
import { ResourcePermissions } from "@/services/resource-permissions";
import { describe, expect, mustExist, test } from "@/test";
import { enableSre, seedSreAgent } from "@/test/sre-agent";
import type { User } from "@/types";
import { SRE_AGENT_ID, SRE_CATALOG_ID, SRE_ENVIRONMENT_ID } from "./definition";

describe("the SRE agent and its tools follow object grants", () => {
  beforeEach(() => {
    enableSre([]);
    config.openappa.enabled = false;
  });

  test("restricting Who can use it on SRE also closes its catalog tools", async ({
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
    await shareWithRole(organizationId, MEMBER_ROLE_NAME);
    const caller = {
      kind: "caller" as const,
      userId: member.id,
      organizationId,
    };
    expect(await canUseAgent(SRE_AGENT_ID, caller)).toBe(true);
    const queries = vi.spyOn(db.$client, "query");
    try {
      expect(await mayUseCatalog(SRE_CATALOG_ID, caller)).toBe(true);
      const statements = queries.mock.calls.flatMap(([statement]) =>
        typeof statement === "string" ? [statement] : [],
      );
      expect(
        statements.filter((statement) =>
          statement.includes('from "resource_permission_policies"'),
        ),
      ).toHaveLength(2);
      expect(
        statements.filter((statement) =>
          statement.includes('from "team_member"'),
        ),
      ).toHaveLength(1);
    } finally {
      queries.mockRestore();
    }

    const key = {
      organizationId,
      resource: "agent" as const,
      scope: SRE_AGENT_ID,
    };
    const policy = await ResourcePermissionPolicyModel.find(key);
    if (!policy) throw new Error("SRE agent policy missing");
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

    expect(await canUseAgent(SRE_AGENT_ID, caller)).toBe(false);
    expect(await mayUseCatalog(SRE_CATALOG_ID, caller)).toBe(false);

    const restricted = await ResourcePermissionPolicyModel.find(key);
    if (!restricted) throw new Error("SRE agent policy missing");
    await ResourcePermissionPolicyModel.replace({
      ...key,
      revision: restricted.revision,
      grants: [
        ...restricted.grants,
        { subject: { type: "user", id: member.id }, actions: ["read"] },
      ],
    });
    expect(await canUseAgent(SRE_AGENT_ID, caller)).toBe(true);
    expect(await mayUseCatalog(SRE_CATALOG_ID, caller)).toBe(false);
  });

  test("combines grants from matching subjects and reloads membership on the next check", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
    makeTeamMember,
  }) => {
    const { organizationId, admin } = await seedSreAgent({
      makeOrganization,
      makeUser,
      makeMember,
    });
    const member = await makeUser();
    await makeMember(member.id, organizationId);
    const team = await makeTeam(organizationId, admin.id);
    await makeTeamMember(team.id, member.id);
    for (const target of [
      { resource: "agent" as const, scope: SRE_AGENT_ID },
      { resource: "mcpRegistry" as const, scope: SRE_CATALOG_ID },
    ]) {
      const key = { organizationId, ...target };
      const policy = mustExist(await ResourcePermissionPolicyModel.find(key));
      await ResourcePermissionPolicyModel.replace({
        ...key,
        revision: policy.revision,
        grants:
          target.resource === "agent"
            ? [
                {
                  subject: { type: "user", id: member.id },
                  actions: ["read"],
                },
                { subject: { type: "team", id: team.id }, actions: ["use"] },
              ]
            : [
                {
                  subject: { type: "user", id: member.id },
                  actions: ["read", "use"],
                },
              ],
      });
    }
    const caller = {
      kind: "caller" as const,
      userId: member.id,
      organizationId,
    };
    expect(await mayUseCatalog(SRE_CATALOG_ID, caller)).toBe(true);
    await TeamModel.removeMember(team.id, member.id);
    expect(await canUseAgent(SRE_AGENT_ID, caller)).toBe(true);
    expect(await mayUseCatalog(SRE_CATALOG_ID, caller)).toBe(false);
    await makeTeamMember(team.id, member.id);
    expect(await mayUseCatalog(SRE_CATALOG_ID, caller)).toBe(true);
    expect(
      await mayUseCatalog(SRE_CATALOG_ID, {
        ...caller,
        organizationId: (await makeOrganization()).id,
      }),
    ).toBe(false);
  });

  test.for([
    { caller: "platform admin", canSee: false },
    { caller: "member", canSee: false },
    { caller: "admin", canSee: true },
    { caller: "custom role with grants", canSee: true },
  ] as const)(
    "$caller",
    async (
      { caller, canSee },
      {
        makeOrganization,
        makeUser,
        makeMember,
        makeAgent,
        makeCustomRole,
        seedAndAssignArchestraTools,
      },
    ) => {
      const { organizationId, admin, tools, envAgent } = await seedSre({
        makeOrganization,
        makeUser,
        makeMember,
        makeAgent,
        seedAndAssignArchestraTools,
      });
      const [podsLog] = tools;

      const user = await userAs(caller, {
        organizationId,
        admin,
        makeUser,
        makeMember,
        makeCustomRole,
      });
      const app = await appAs(user, organizationId, [
        agentRoutes,
        agentToolRoutes,
        chatRoutes,
      ]);
      const body = async (url: string) => {
        const response = await app.inject({ method: "GET", url });
        expect(response.statusCode, response.body).toBe(200);
        return response.body;
      };

      try {
        for (const url of [
          "/api/agents/chat-roster/page?limit=100",
          `/api/agents/chat-roster?ids=${SRE_AGENT_ID}`,
        ]) {
          expect((await body(url)).includes(SRE_AGENT_ID), url).toBe(canSee);
        }
        expect(
          (
            await app.inject({
              method: "GET",
              url: `/api/agents/${SRE_AGENT_ID}`,
            })
          ).statusCode,
        ).toBe(canSee ? 200 : 404);
        expect(
          (
            await app.inject({
              method: "POST",
              url: "/api/chat/conversations",
              payload: { agentId: SRE_AGENT_ID },
            })
          ).statusCode,
        ).toBe(canSee ? 200 : 404);
        expect(
          await ResourcePermissions.allows({
            organizationId,
            userId: user.id,
            resource: "agent",
            scope: SRE_AGENT_ID,
            action: "use",
          }),
        ).toBe(canSee);

        for (const url of [
          `/api/agents/${envAgent.id}/tools`,
          `/api/agent-tools?agentId=${envAgent.id}&skipPagination=true`,
        ]) {
          expect((await body(url)).includes(podsLog.id), url).toBe(canSee);
        }
        const search = await executeArchestraTool(
          TOOL_SEARCH_TOOLS_FULL_NAME,
          { query: "Kubernetes pods", limit: 50 },
          {
            agent: { id: envAgent.id, name: envAgent.name },
            agentId: envAgent.id,
            organizationId,
            userId: user.id,
          },
        );
        const found = (
          search.structuredContent as { tools: { toolName: string }[] }
        ).tools.map(({ toolName }) => toolName);
        const sreToolNames = new Set(tools.map(({ name }) => name));
        expect(found.some((name) => sreToolNames.has(name))).toBe(canSee);
        expect(await AgentModel.findById(SRE_AGENT_ID)).not.toBeNull();
      } finally {
        await app.close();
      }
    },
  );

  test.for([
    { caller: "platform admin", canUse: false },
    { caller: "member", canUse: false },
    { caller: "admin", canUse: true },
  ] as const)(
    "$caller: server inspection, tool rows, delegation and OAuth clients",
    async (
      { caller, canUse },
      {
        makeOrganization,
        makeUser,
        makeMember,
        makeAgent,
        makeCustomRole,
        seedAndAssignArchestraTools,
      },
    ) => {
      const { organizationId, admin, server, tools, envAgent } = await seedSre({
        makeOrganization,
        makeUser,
        makeMember,
        makeAgent,
        seedAndAssignArchestraTools,
      });
      const user = await userAs(caller, {
        organizationId,
        admin,
        makeUser,
        makeMember,
        makeCustomRole,
      });
      const app = await appAs(user, organizationId, [
        agentToolRoutes,
        mcpServerRoutes,
        toolRoutes,
        oauthClientsRoutes,
        agentRoutes,
      ]);
      const send = (method: "GET" | "POST", url: string, payload?: object) =>
        app.inject({ method, url, payload });
      const lists = async (url: string, id: string) => {
        const response = await send("GET", url);
        return response.statusCode === 200 && response.body.includes(id);
      };

      try {
        for (const payload of [
          { method: "tools/list" },
          { method: "tools/call", toolName: "pods_log", toolArguments: {} },
        ]) {
          const { statusCode } = await send(
            "POST",
            `/api/mcp_server/${server.id}/inspect`,
            payload,
          );
          // The Registry gate refuses with 403. Past it, the inspection fails
          // only because no server runs.
          expect(statusCode === 403, payload.method).toBe(!canUse);
        }
        expect(
          await lists(`/api/mcp_server/${server.id}/tools`, tools[0].id),
        ).toBe(canUse);
        const listedTools: string[] = [];
        for (let offset = 0; ; offset += 100) {
          const page = (
            await send("GET", `/api/tools?limit=100&offset=${offset}`)
          ).json();
          listedTools.push(...page.data.map(({ id }: { id: string }) => id));
          if (!page.pagination.hasNext) break;
        }
        expect(listedTools.includes(tools[0].id)).toBe(canUse);
        if (caller === "member") return;
        expect(
          await lists(
            "/api/tools/with-assignments?search=kubernetes&limit=100&offset=0",
            tools[0].id,
          ),
        ).toBe(canUse);
        await AgentToolModel.syncDelegations(envAgent.id, [SRE_AGENT_ID]);
        const delegation = mustExist(
          await ToolModel.findDelegationTool(SRE_AGENT_ID),
        );
        expect(
          await lists(
            `/api/agent-tools?agentId=${envAgent.id}&skipPagination=true`,
            delegation.id,
          ),
        ).toBe(canUse);
        const assigned = (
          await send("GET", `/api/agents/${envAgent.id}`)
        ).json().tools as { id: string; delegateToAgentId: string | null }[];
        expect(assigned.some(({ id }) => id === tools[0].id)).toBe(canUse);
        expect(
          assigned.some(
            ({ delegateToAgentId }) => delegateToAgentId === SRE_AGENT_ID,
          ),
        ).toBe(canUse);
        for (const url of [
          `/api/agents/${SRE_AGENT_ID}/default-suggested-prompts`,
          `/api/agents/${SRE_AGENT_ID}/mcp-tool-preview`,
          `/api/agents/${SRE_AGENT_ID}/tools`,
          `/api/agents/${SRE_AGENT_ID}/delegations`,
        ]) {
          expect((await send("GET", url)).statusCode === 404, url).toBe(
            !canUse,
          );
        }
        expect(await lists("/api/agent-delegations", SRE_AGENT_ID)).toBe(
          canUse,
        );
        expect(
          (
            await send("POST", `/api/agents/${envAgent.id}/delegations`, {
              targetAgentIds: [SRE_AGENT_ID],
            })
          ).statusCode,
        ).toBe(canUse ? 200 : 404);
        expect(
          (
            await send("POST", "/api/oauth-clients", {
              name: "sre",
              scopes: ["mcp"],
              grantType: "authorization_code",
              redirectUris: ["https://app.example.com/callback"],
              allowedGatewayIds: [SRE_AGENT_ID],
            })
          ).statusCode,
        ).toBe(canUse ? 200 : 404);
      } finally {
        await app.close();
      }
    },
  );

  test.for([
    { caller: "platform admin", canSee: false },
    { caller: "admin", canSee: true },
  ] as const)(
    "$caller: SRE chats and built-in tool assignments",
    async (
      { caller, canSee },
      {
        makeOrganization,
        makeUser,
        makeMember,
        makeAgent,
        makeConversation,
        makeCustomRole,
        seedAndAssignArchestraTools,
      },
    ) => {
      const { organizationId, admin } = await seedSre({
        makeOrganization,
        makeUser,
        makeMember,
        makeAgent,
        seedAndAssignArchestraTools,
      });
      await seedAndAssignArchestraTools(SRE_AGENT_ID);
      const user = await userAs(caller, {
        organizationId,
        admin,
        makeUser,
        makeMember,
        makeCustomRole,
      });
      const [conversation, deleted] = await Promise.all(
        [1, 2].map(() =>
          makeConversation(SRE_AGENT_ID, { userId: user.id, organizationId }),
        ),
      );
      await db
        .update(schema.conversationsTable)
        .set({ deletedAt: new Date() })
        .where(eq(schema.conversationsTable.id, deleted.id));
      const app = await appAs(user, organizationId, [
        chatRoutes,
        internalMcpCatalogRoutes,
      ]);

      try {
        for (const url of [
          `/api/chat/conversations/${conversation.id}`,
          "/api/chat/conversations",
          "/api/chat/conversations?search=Test",
          "/api/chat/conversations/deleted",
          `/api/internal_mcp_catalog/${ARCHESTRA_MCP_CATALOG_ID}/tools`,
        ]) {
          const response = await app.inject({ method: "GET", url });
          expect(response.statusCode, response.body).toBe(200);
          expect(response.body.includes(SRE_AGENT_ID), url).toBe(canSee);
        }
      } finally {
        await app.close();
      }
    },
  );

  test("A2A refuses the SRE agent to an unbound client and to the system caller", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    seedAndAssignArchestraTools,
  }) => {
    const { organizationId, admin, envAgent } = await seedSre({
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      seedAndAssignArchestraTools,
    });
    const { oauthClient } = await McpOauthClientModel.create({
      organizationId,
      authorId: admin.id,
      name: "service",
      allowedGatewayIds: [SRE_AGENT_ID, envAgent.id],
    });
    const token = `mcp_at_${crypto.randomUUID()}`;
    await OAuthAccessTokenModel.createClientCredentialsToken({
      tokenHash: OAuthAccessTokenModel.hashTokenForLookup(token),
      clientId: oauthClient.clientId,
      expiresAt: new Date(Date.now() + 3_600_000),
      scopes: [A2A_OAUTH_SCOPE],
      referenceId: `${MCP_OAUTH_CLIENT_REFERENCE_PREFIX}${oauthClient.id}`,
    });
    expect(
      await validateMCPGatewayToken(envAgent.id, token, "a2a"),
    ).not.toBeNull();
    expect(
      await validateMCPGatewayToken(SRE_AGENT_ID, token, "a2a"),
    ).toBeNull();
    await expect(
      executeA2AMessage({
        agentId: SRE_AGENT_ID,
        message: "Why did a pod restart?",
        organizationId,
        userId: "system",
      }),
    ).rejects.toThrow(`Agent ${SRE_AGENT_ID} not found`);
  });
});

/** An admin sharing the SRE agent and Kubernetes catalog with a role. */
async function shareWithRole(organizationId: string, roleId: string) {
  for (const target of [
    { resource: "agent" as const, scope: SRE_AGENT_ID },
    { resource: "mcpRegistry" as const, scope: SRE_CATALOG_ID },
  ]) {
    const key = { organizationId, ...target };
    const policy = await ResourcePermissionPolicyModel.find(key);
    if (!policy) throw new Error("the SRE resource has no permission policy");
    const replaced = await ResourcePermissionPolicyModel.replace({
      ...key,
      revision: policy.revision,
      grants: [
        ...policy.grants,
        { subject: { type: "role", id: roleId }, actions: ["read", "use"] },
      ],
    });
    if (!replaced) throw new Error("the SRE policy changed meanwhile");
  }
}

type Caller = "admin" | "platform admin" | "member" | "custom role with grants";

/** The admin who seeded the SRE agent, or a new member with the caller's role. */
async function userAs(
  caller: Caller,
  context: {
    organizationId: string;
    admin: User;
    makeUser: () => Promise<User>;
    makeMember: (
      userId: string,
      organizationId: string,
      overrides: { role: string },
    ) => Promise<unknown>;
    makeCustomRole: (
      organizationId: string,
      overrides: { permission: Record<string, string[]> },
    ) => Promise<{ id: string; role: string }>;
  },
): Promise<User> {
  const { organizationId, makeUser, makeMember, makeCustomRole } = context;
  const withRole = async (role: string) => {
    const created = await makeUser();
    await makeMember(created.id, organizationId, { role });
    return created;
  };
  switch (caller) {
    case "admin":
      return context.admin;
    case "platform admin":
      return withRole(PLATFORM_ADMIN_ROLE_NAME);
    case "member":
      return withRole(MEMBER_ROLE_NAME);
    case "custom role with grants": {
      const { id, role } = await makeCustomRole(organizationId, {
        permission: {
          agent: ["read"],
          chat: ["read", "create"],
        },
      });
      const created = await withRole(role);
      await shareWithRole(organizationId, id);
      return created;
    }
  }
}

/** The given routes, with every request authenticated as `user`. */
async function appAs(
  user: User,
  organizationId: string,
  routes: FastifyPluginAsyncZod[],
) {
  const app = createFastifyInstance();
  app.addHook("onRequest", async (request) => {
    Object.assign(request, { user, organizationId });
  });
  for (const plugin of routes) await app.register(plugin);
  return app;
}

/** The seeded SRE install and agent, and an agent in the SRE environment. */
async function seedSre(fixtures: {
  makeOrganization: () => Promise<{ id: string }>;
  makeUser: () => Promise<User>;
  makeMember: (
    userId: string,
    organizationId: string,
    overrides: { role: string },
  ) => Promise<unknown>;
  makeAgent: (overrides: {
    organizationId: string;
    authorId: string;
    agentType: "agent";
    environmentId: string;
    access: "org";
  }) => Promise<{ id: string; name: string }>;
  seedAndAssignArchestraTools: (agentId: string) => Promise<unknown>;
}) {
  const { makeAgent, seedAndAssignArchestraTools } = fixtures;
  const { organizationId, admin, server, tools } = await seedSreAgent(fixtures);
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
  // An org-wide agent in the SRE environment an admin gave a Kubernetes tool.
  const envAgent = await makeAgent({
    organizationId,
    authorId: admin.id,
    agentType: "agent",
    environmentId: SRE_ENVIRONMENT_ID,
    access: "org",
  });
  await db
    .update(schema.agentsTable)
    .set({ accessAllTools: true })
    .where(eq(schema.agentsTable.id, envAgent.id));
  await seedAndAssignArchestraTools(envAgent.id);
  await AgentToolModel.create(envAgent.id, tools[0].id, {
    mcpServerId: server.id,
  });
  return { organizationId, admin, server, tools, envAgent };
}
