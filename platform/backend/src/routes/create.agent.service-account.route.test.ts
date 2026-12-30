import { and, eq, sql } from "drizzle-orm";
import { vi } from "vitest";
import { authPlugin } from "@/auth/fastify-plugin";
import db, { schema } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { agentRuntimeManager } from "@/k8s/agent-runtime";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import {
  A2AContextModel,
  A2ATaskModel,
  AgentModel,
  AgentRunModel,
  AgentWorkspaceModel,
  AuditLogModel,
} from "@/models";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ServiceAccountModel from "@/models/service-account";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import a2aRemoteAgentRoutes from "./a2a-remote-agent/a2a-remote-agent.routes";
import { makeAgentCard } from "./a2a-remote-agent/a2a-remote-agent.test-helpers";
import agentRoutes from "./agent";
import agentRuntimeRoutes from "./agent-runtime/agent-runtime.routes";
import appRoutes from "./app/app.routes";
import auditLogRoutes from "./audit-log/audit-log.routes";
import internalMcpCatalogRoutes from "./internal-mcp-catalog";
import knowledgeBaseRoutes from "./knowledge-base";
import knowledgeFileRoutes from "./knowledge-file/knowledge-file.routes";
import llmProviderApiKeyRoutes from "./llm-provider-api-keys";
import pluginRoutes from "./plugin/plugin.routes";
import projectRoutes from "./project/project.routes";
import serviceAccountRoutes from "./service-account";
import skillRoutes from "./skill/skill.routes";
import virtualApiKeyRoutes from "./virtual-api-key/virtual-api-key.routes";

vi.mock("@/observability");

const releaseSkill = (instructions: string) =>
  `---\nname: release-guide\ndescription: A release guide.\n---\n${instructions}`;

describe("Resource creation with service-account authentication", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let serviceAccountId: string;
  let authorization: string;

  beforeEach(async ({ makeOrganization }) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url === "http://127.0.0.1:1/v1/models")
          return Response.json({ data: [] });
        throw new Error(`Unexpected network request: ${url}`);
      }),
    );
    const organization = await makeOrganization();
    organizationId = organization.id;
    const account = await ServiceAccountModel.create({
      organizationId,
      name: "Local automation bot",
      role: "admin",
      createdBy: null,
    });
    serviceAccountId = account.id;
    const token = await ServiceAccountModel.createToken({
      serviceAccountId,
      organizationId,
      name: "Agent lifecycle",
    });
    authorization = token.token;
    app = createFastifyInstance();
    await app.register(authPlugin);
    registerAuditLogHook(app);
    await app.register(agentRoutes);
    await app.register(agentRuntimeRoutes);
    await app.register(auditLogRoutes);
    await app.register(serviceAccountRoutes);
    await app.register(skillRoutes);
    await app.register(knowledgeBaseRoutes);
    await app.register(internalMcpCatalogRoutes);
    await app.register(knowledgeFileRoutes);
    await app.register(virtualApiKeyRoutes);
    await app.register(llmProviderApiKeyRoutes);
    await app.register(pluginRoutes);
    await app.register(appRoutes);
    await app.register(projectRoutes);
    await app.register(a2aRemoteAgentRoutes);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  test("creates a project the service account owns", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization },
      payload: { name: "Automation project" },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      name: "Automation project",
      viewerRole: "owner",
      // Its own grant is ownership, not sharing.
      visibility: null,
    });
  });

  test.each([
    {
      url: "/api/knowledge-directories",
      payload: { name: "Shared notes" },
    },
    {
      url: "/api/apps",
      payload: { name: "Automation dashboard" },
    },
    {
      url: "/api/plugins",
      payload: {
        displayName: "Automation plugin",
        clientType: "claude-code",
        files: [{ path: "README.md", content: "Automation instructions" }],
      },
    },
    {
      url: "/api/internal_mcp_catalog",
      payload: {
        name: "Automation tools",
        serverType: "remote",
        serverUrl: "https://tools.example.invalid/mcp",
      },
    },
    {
      url: "/api/llm-virtual-keys",
      payload: { name: "Automation key", keyType: "standard" },
    },
    {
      url: "/api/llm-provider-api-keys",
      payload: {
        name: "Local inference",
        provider: "ollama",
        // A service account owns no key of its own; it creates shared ones.
        shared: true,
        baseUrl: "http://127.0.0.1:1",
      },
    },

    {
      url: "/api/skills",
      payload: {
        content:
          "---\nname: automation-guide\ndescription: A shared automation guide.\n---\nUse this guide to prepare a release.",
      },
    },
    {
      url: "/api/knowledge-bases",
      payload: { name: "Automation knowledge" },
    },
    {
      url: "/api/service-accounts",
      payload: { name: "Deployment assistant", role: "member" },
    },
  ])(
    "attributes service-account-created resources at $url",
    async ({ url, payload }) => {
      let requestPayload: Record<string, unknown> = payload;
      if (url === "/api/llm-virtual-keys") {
        const provider = await app.inject({
          method: "POST",
          url: "/api/llm-provider-api-keys",
          headers: { authorization },
          payload: {
            name: "Local provider",
            provider: "ollama",
            baseUrl: "http://127.0.0.1:1",
            shared: true,
          },
        });
        expect(provider.statusCode, provider.body).toBe(200);
        requestPayload = {
          ...payload,
          providerApiKeys: [
            { provider: "ollama", providerApiKeyId: provider.json().id },
          ],
        };
      }
      const response = await app.inject({
        method: "POST",
        url,
        headers: { authorization },
        payload: requestPayload,
      });
      expect(response.statusCode, response.body).toBe(200);
      const resource = response.json();
      expect(resource.createdBy).toMatchObject({
        id: `service-account:${serviceAccountId}`,
        name: "Local automation bot",
        type: "service_account",
        email: null,
      });
      if (url !== "/api/knowledge-directories") {
        const read = await app.inject({
          method: "GET",
          url: `${url}/${resource.id}`,
          headers: { authorization },
        });
        expect(read.statusCode, read.body).toBe(200);
        expect(read.json().createdBy).toEqual(resource.createdBy);
      }
      const list = await app.inject({
        method: "GET",
        url,
        headers: { authorization },
      });
      expect(list.statusCode, list.body).toBe(200);
      const rows = Array.isArray(list.json()) ? list.json() : list.json().data;
      expect(
        rows.find((row: { id: string }) => row.id === resource.id)?.createdBy,
        JSON.stringify(rows),
      ).toEqual(resource.createdBy);
    },
  );

  // The role holds no action on every object, so each object below is reached
  // only through the access its creation granted.
  describe("access to what it creates, with a role that only creates", () => {
    beforeEach(async ({ makeCustomRole }) => {
      const role = await makeCustomRole(organizationId, {
        permission: {
          agent: ["read", "create"],
          app: ["read", "create"],
          knowledgeSource: ["read", "create"],
          llmProviderApiKey: ["read", "create"],
          llmVirtualKey: ["read", "create"],
          mcpGateway: ["read", "create"],
          mcpRegistry: ["read", "create"],
          plugin: ["read", "create"],
          skill: ["read", "create"],
        },
      });
      await ServiceAccountModel.update(serviceAccountId, organizationId, {
        role: role.role,
      });
    });

    test.each([
      {
        resource: "agent" as const,
        url: "/api/agents",
        payload: { name: "Release helper", agentType: "agent" },
      },
      {
        resource: "mcpGateway" as const,
        url: "/api/agents",
        payload: { name: "Release gateway", agentType: "mcp_gateway" },
      },
      {
        resource: "externalAgent" as const,
        url: "/api/a2a/remote-agents",
        payload: {
          source: { type: "inline_card", agentCard: makeAgentCard() },
          auth: { type: "none" },
        },
      },
      {
        resource: "app" as const,
        url: "/api/apps",
        payload: { name: "Release dashboard" },
      },
      {
        resource: "plugin" as const,
        url: "/api/plugins",
        payload: {
          displayName: "Release plugin",
          clientType: "claude-code",
          files: [{ path: "README.md", content: "Release instructions" }],
        },
      },
      {
        resource: "mcpRegistry" as const,
        url: "/api/internal_mcp_catalog",
        payload: {
          name: "Release tools",
          serverType: "remote",
          serverUrl: "https://tools.example.invalid/mcp",
        },
      },
      {
        resource: "skill" as const,
        url: "/api/skills",
        payload: { content: releaseSkill("Prepare the release.") },
      },
      {
        resource: "knowledgeFile" as const,
        url: "/api/knowledge-files",
        payload: {
          filename: "release.md",
          mimeType: "text/markdown",
          content: Buffer.from("Release notes").toString("base64"),
        },
      },
      {
        resource: "llmVirtualKey" as const,
        url: "/api/llm-virtual-keys",
        payload: { name: "Release key", keyType: "standard" },
      },
    ])(
      "gets full access to the $resource it creates",
      async ({ resource, url, payload }) => {
        let requestPayload: Record<string, unknown> = payload;
        if (resource === "llmVirtualKey") {
          const provider = await app.inject({
            method: "POST",
            url: "/api/llm-provider-api-keys",
            headers: { authorization },
            payload: {
              name: "Local provider",
              provider: "ollama",
              baseUrl: "http://127.0.0.1:1",
              shared: true,
            },
          });
          expect(provider.statusCode, provider.body).toBe(200);
          requestPayload = {
            ...payload,
            providerApiKeys: [
              { provider: "ollama", providerApiKeyId: provider.json().id },
            ],
          };
        }
        const created = await app.inject({
          method: "POST",
          url,
          headers: { authorization },
          payload: requestPayload,
        });
        expect(created.statusCode, created.body).toBe(200);
        const { id } = created.json();

        const policy = await ResourcePermissionPolicyModel.find({
          organizationId,
          resource,
          scope: id,
        });
        expect(policy?.grants).toEqual([
          {
            subject: { type: "serviceAccount", id: serviceAccountId },
            actions: expect.arrayContaining([
              "read",
              "update",
              "delete",
              "manage-permissions",
            ]),
          },
        ]);
        const list = await app.inject({
          method: "GET",
          url,
          headers: { authorization },
        });
        expect(list.statusCode, list.body).toBe(200);
        const rows = Array.isArray(list.json())
          ? list.json()
          : list.json().data;
        expect(rows.map((row: { id: string }) => row.id)).toContain(id);
      },
    );

    test("reads, updates and deletes the skill it created", async () => {
      const created = await app.inject({
        method: "POST",
        url: "/api/skills",
        headers: { authorization },
        payload: { content: releaseSkill("Prepare the release.") },
      });
      expect(created.statusCode, created.body).toBe(200);
      const url = `/api/skills/${created.json().id}`;

      const read = await app.inject({ url, headers: { authorization } });
      expect(read.statusCode, read.body).toBe(200);
      const updated = await app.inject({
        method: "PUT",
        url,
        headers: { authorization },
        payload: { content: releaseSkill("Announce the release.") },
      });
      expect(updated.statusCode, updated.body).toBe(200);
      expect(updated.json().content).toContain("Announce the release.");
      const deleted = await app.inject({
        method: "DELETE",
        url,
        headers: { authorization },
      });
      expect(deleted.statusCode, deleted.body).toBe(200);
    });
  });

  test("creates a shared agent on a healthy generated-column schema and audits the real actor", async () => {
    const column = await db.execute(sql`
      SELECT is_generated FROM information_schema.columns
      WHERE table_name = 'agents' AND column_name = 'built_in'
    `);
    expect(column.rows).toEqual([{ is_generated: "ALWAYS" }]);

    const list = await app.inject({
      method: "GET",
      url: "/api/agents?limit=1",
      headers: { authorization },
    });
    expect(list.statusCode).toBe(200);

    const response = await app.inject({
      method: "POST",
      url: "/api/agents",
      headers: { authorization },
      payload: { name: "Release helper", agentType: "agent" },
    });
    expect(response.statusCode, response.body).toBe(200);
    const agent = response.json();
    expect(agent).toMatchObject({
      name: "Release helper",
      organizationId,
      authorId: null,
      builtIn: false,
    });
    expect(await AgentModel.findById(agent.id)).toMatchObject({
      authorId: null,
      builtIn: false,
    });

    const read = await app.inject({
      method: "GET",
      url: `/api/agents/${agent.id}`,
      headers: { authorization },
    });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({
      id: agent.id,
      authorId: null,
      createdByServiceAccountId: serviceAccountId,
      createdBy: {
        id: `service-account:${serviceAccountId}`,
        type: "service_account",
        name: "Local automation bot",
        email: null,
      },
    });

    await expect
      .poll(async () => {
        return db
          .select()
          .from(schema.auditLogsTable)
          .where(
            and(
              eq(schema.auditLogsTable.resourceId, agent.id),
              eq(schema.auditLogsTable.action, "agent.created"),
            ),
          );
      })
      .toEqual([
        expect.objectContaining({
          actorId: null,
          actorName: "Local automation bot",
          actorEmail: `${serviceAccountId}@service-account.local`,
          actorType: "service_account",
          outcome: "success",
          before: null,
          after: expect.objectContaining({ name: "Release helper" }),
        }),
      ]);
  });

  for (const agentType of ["agent", "mcp_gateway"] as const) {
    test(`rejects a foreign organization for ${agentType} creation`, async ({
      makeOrganization,
    }) => {
      const foreignOrganization = await makeOrganization();
      const response = await app.inject({
        method: "POST",
        url: "/api/agents",
        headers: { authorization },
        payload: {
          name: "Organization boundary probe",
          organizationId: foreignOrganization.id,
          agentType,
        },
      });
      expect(response.statusCode, response.body).toBe(403);
      expect(response.json().error.message).toBe(
        "Cannot create an agent in another organization",
      );
      expect(
        await db
          .select()
          .from(schema.agentsTable)
          .where(eq(schema.agentsTable.name, "Organization boundary probe")),
      ).toHaveLength(0);
    });
  }

  for (const endpoint of ["list", "detail"]) {
    test(`an own-only service account can read its audit ${endpoint} without seeing other actors`, async ({
      makeCustomRole,
      makeOrganization,
    }) => {
      const role = await makeCustomRole(organizationId, {
        role: "automation-audit-reader",
        permission: { agent: ["read", "create", "admin"], auditLog: ["read"] },
      });
      await ServiceAccountModel.update(serviceAccountId, organizationId, {
        role: role.role,
      });
      const ownEvents = [];
      for (const name of ["First audited helper", "Second audited helper"]) {
        const response = await app.inject({
          method: "POST",
          url: "/api/agents",
          headers: { authorization },
          payload: { name, agentType: "agent" },
        });
        expect(response.statusCode, response.body).toBe(200);
        const agent = response.json();
        await expect
          .poll(
            async () =>
              (
                await AuditLogModel.findPaginated({
                  organizationId,
                  resourceId: agent.id,
                  limit: 10,
                  offset: 0,
                })
              ).data.length,
          )
          .toBe(1);
        const audit = await AuditLogModel.findPaginated({
          organizationId,
          resourceId: agent.id,
          limit: 10,
          offset: 0,
        });
        ownEvents.push(audit.data[0]);
      }
      const foreignOrganization = await makeOrganization();
      const otherActor = await ServiceAccountModel.create({
        organizationId,
        name: "Other automation bot",
        role: "admin",
        createdBy: null,
      });
      const otherEvents = [];
      for (const override of [
        {
          actorType: "service_account" as const,
          actorEmail: `${otherActor.id}@service-account.local`,
        },
        {
          actorType: "user" as const,
          actorEmail: `${serviceAccountId}@service-account.local`,
        },
        { organizationId: foreignOrganization.id },
      ]) {
        otherEvents.push(
          await AuditLogModel.create({
            organizationId,
            actorId: null,
            actorType: "service_account",
            actorEmail: `${serviceAccountId}@service-account.local`,
            action: "agent.created",
            outcome: "success",
            occurredAt: new Date(),
            ...override,
          }),
        );
      }
      if (endpoint === "detail") {
        for (const event of ownEvents) {
          const response = await app.inject({
            method: "GET",
            url: `/api/audit-logs/${event.id}`,
            headers: { authorization },
          });
          expect(response.statusCode, response.body).toBe(200);
          expect(response.json().id).toBe(event.id);
        }
        for (const event of otherEvents) {
          const response = await app.inject({
            method: "GET",
            url: `/api/audit-logs/${event.id}`,
            headers: { authorization },
          });
          expect(response.statusCode).toBe(404);
        }
        return;
      }
      const first = await app.inject({
        method: "GET",
        url: `/api/audit-logs?limit=1&actorId=service-account:${otherActor.id}`,
        headers: { authorization },
      });
      expect(first.statusCode, first.body).toBe(200);
      expect(
        first.json().data.map((event: { id: string }) => event.id),
      ).toEqual([ownEvents[1].id]);
      expect(first.json().pagination.hasNext).toBe(true);
      const second = await app.inject({
        method: "GET",
        url: `/api/audit-logs?limit=1&cursor=${encodeURIComponent(first.json().pagination.nextCursor)}`,
        headers: { authorization },
      });
      expect(second.statusCode, second.body).toBe(200);
      expect(
        second.json().data.map((event: { id: string }) => event.id),
      ).toEqual([ownEvents[0].id]);
      expect(second.json().pagination.hasNext).toBe(false);
      const wrongType = await app.inject({
        method: "GET",
        url: "/api/audit-logs?actorType=user",
        headers: { authorization },
      });
      expect(wrongType.statusCode).toBe(200);
      expect(wrongType.json().data).toEqual([]);
    });
  }

  // The requested scope no longer decides who may create: visibility comes
  // from the grants a creator sets on what they just created, so org scope is
  // not an admin-only act any more. The role restriction that survives is the
  // base one — a role without `agent:create` still cannot create at all.
  test("preserves role restrictions for a service account without agent-create permission", async ({
    makeCustomRole,
  }) => {
    await ServiceAccountModel.update(serviceAccountId, organizationId, {
      role: "member",
    });
    const allowed = await app.inject({
      method: "POST",
      url: "/api/agents",
      headers: { authorization },
      payload: { name: "Restricted automation", agentType: "agent" },
    });
    expect(allowed.statusCode, allowed.body).toBe(200);

    const readOnly = await makeCustomRole(organizationId, {
      permission: { agent: ["read"] },
    });
    await ServiceAccountModel.update(serviceAccountId, organizationId, {
      role: readOnly.role,
    });
    const refused = await app.inject({
      method: "POST",
      url: "/api/agents",
      headers: { authorization },
      payload: { name: "Refused automation", agentType: "agent" },
    });
    expect(refused.statusCode).toBe(403);
    expect(
      await db
        .select()
        .from(schema.agentsTable)
        .where(eq(schema.agentsTable.name, "Refused automation")),
    ).toHaveLength(0);
  });

  test("creates a team-scoped gateway without a synthetic user foreign key", async ({
    makeUser,
    makeTeam,
  }) => {
    const user = await makeUser();
    const team = await makeTeam(organizationId, user.id);
    const response = await app.inject({
      method: "POST",
      url: "/api/agents",
      headers: { authorization },
      payload: {
        name: "Shared automation gateway",
        agentType: "mcp_gateway",
        initialGrants: [
          { subject: { type: "team", id: team.id }, actions: ["read", "use"] },
        ],
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    const gateway = response.json();
    expect(gateway).toMatchObject({ authorId: null });
    // The team is reached through the grant the create wrote.
    const policy = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "mcpGateway",
      scope: gateway.id,
    });
    expect(policy?.grants).toContainEqual({
      subject: { type: "team", id: team.id },
      actions: ["read", "use"],
    });
  });
  test("real API-key authentication preserves account-owned run and workspace access", async ({
    makeAgent,
    makeServiceAccount,
  }) => {
    vi.spyOn(agentRuntimeManager, "isEnabled", "get").mockReturnValue(true);
    const agent = await makeAgent({ organizationId });
    const context = await A2AContextModel.create({
      actorKind: "serviceAccount",
      actorId: serviceAccountId,
    });
    const task = await A2ATaskModel.create({
      contextId: context.id,
      agentId: agent.id,
      state: "TASK_STATE_COMPLETED",
    });
    const run = await AgentRunModel.create({
      organizationId,
      taskId: task.id,
      agentId: agent.id,
      actorKind: "serviceAccount",
      actorId: serviceAccountId,
      actorUserId: null,
      workloadName: `account-run-${task.id}`,
      backend: "kubernetes",
      runtimeScope: "local",
    });
    await AgentRunModel.close({ id: run.id, logs: "retained transcript" });
    const workspace = await AgentWorkspaceModel.create({
      organizationId,
      agentId: agent.id,
      actorKind: "serviceAccount",
      actorId: serviceAccountId,
      backend: "kubernetes",
      runtimeScope: "local",
      workloadName: run.workloadName,
      state: "suspended",
      lastTaskId: task.id,
      expiresAt: new Date(Date.now() + 3600000),
    });
    const outsider = await makeServiceAccount(organizationId, {
      role: "admin",
    });
    const foreign = await ServiceAccountModel.createToken({
      serviceAccountId: outsider.id,
      organizationId,
      name: "other account",
    });
    const url = `/api/agent-runs/${task.id}`;
    for (const [method, path] of [
      ["GET", url],
      ["DELETE", `${url}/workspace`],
    ] as const) {
      const denied = await app.inject({
        method,
        url: path,
        headers: { authorization: foreign.token },
      });
      expect(denied.statusCode, denied.body).toBe(404);
    }
    const detail = await app.inject({
      method: "GET",
      url,
      headers: { authorization },
    });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().actorKind).toBe("serviceAccount");
    const renamed = await app.inject({
      method: "PATCH",
      url,
      headers: { authorization },
      payload: { title: "Updated automation run" },
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    vi.spyOn(agentRuntimeManager, "deleteWorkspace").mockResolvedValue();
    vi.spyOn(agentRuntimeManager, "releaseRun").mockResolvedValue();
    const removed = await app.inject({
      method: "DELETE",
      url: `${url}/workspace`,
      headers: { authorization },
    });
    expect(removed.statusCode, removed.body).toBe(200);
    expect((await AgentWorkspaceModel.findById(workspace.id))?.state).toBe(
      "deleted",
    );
    expect((await AgentRunModel.findByTaskId(task.id))?.logs).toBe(
      "retained transcript",
    );
    await ServiceAccountModel.update(serviceAccountId, organizationId, {
      disabled: true,
    });
    expect(
      (await app.inject({ method: "GET", url, headers: { authorization } }))
        .statusCode,
    ).toBe(401);
  });
});
