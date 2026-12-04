import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AgentModel from "@/models/agent";
import AuditLogModel from "@/models/audit-log";
import EnvironmentModel from "@/models/environment";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import KnowledgeBaseConnectorModel from "@/models/knowledge-base-connector";
import LimitModel from "@/models/limit";
import McpServerModel from "@/models/mcp-server";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import SkillEnvironmentModel from "@/models/skill-environment";
import environmentRoutes from "@/routes/environment";
import { SRE_CATALOG_ID } from "@/services/sre-agent/definition";
import { beforeEach, describe, expect, test } from "@/test";
import {
  createRestrictedEnvironment,
  grantEnvironmentDeployKinds,
} from "@/test/environments";
import { useRouteTestApp } from "@/test/route-test-app";

describe("environment dependents", () => {
  const ctx = useRouteTestApp(environmentRoutes);

  beforeEach(async ({ makeMember }) => {
    await makeMember(ctx.user.id, ctx.organizationId, { role: "admin" });
    registerAuditLogHook(ctx.app);
  });

  test("protected catalog names require their own grants even for wildcard administrators", async ({
    makeInternalMcpCatalog,
    makeUser,
  }) => {
    const source = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Protected workspace",
    });
    const owner = await makeUser();
    await makeInternalMcpCatalog({
      id: SRE_CATALOG_ID,
      organizationId: ctx.organizationId,
      environmentId: source.id,
      authorId: owner.id,
      access: "personal",
      name: "Protected tools",
    });
    const response = await ctx.app.inject(`/api/environments/${source.id}`);
    expect(response.statusCode).toBe(200);
    expect(response.json().dependents).toEqual([
      {
        kind: "mcpServer",
        id: null,
        name: "MCP server you cannot view",
        canReassign: false,
        blockedReason: null,
        blockedCode: null,
      },
    ]);
  });

  test("an app reader sees its backing catalog without registry read permission", async ({
    makeUser,
    makeMember,
    makeApp,
  }) => {
    const source = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "App workspace",
    });
    const reader = await makeUser();
    await makeMember(reader.id, ctx.organizationId, { role: "member" });
    const app = await makeApp({
      organizationId: ctx.organizationId,
      authorId: reader.id,
      environmentId: source.id,
      name: "Workspace helper",
      access: "personal",
    });
    const server = await McpServerModel.findById(app.mcpServerId ?? "");
    ctx.user = reader;
    const response = await ctx.app.inject(`/api/environments/${source.id}`);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().dependents).toEqual([
      {
        kind: "app",
        id: server?.catalogId,
        name: app.name,
        canReassign: false,
        blockedReason: null,
        blockedCode: null,
      },
    ]);
  });

  test("moving an app-backed catalog also requires app deployment rights on the destination", async ({
    makeUser,
    makeMember,
    makeApp,
  }) => {
    const source = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Source",
    });
    const member = await makeUser();
    await makeMember(member.id, ctx.organizationId, { role: "member" });
    const app = await makeApp({
      organizationId: ctx.organizationId,
      authorId: member.id,
      environmentId: source.id,
      name: "Workspace helper",
      access: "personal",
    });
    const server = await McpServerModel.findById(app.mcpServerId ?? "");
    const catalogId = server?.catalogId ?? "";
    await ResourcePermissionPolicyModel.replace({
      organizationId: ctx.organizationId,
      resource: "mcpRegistry",
      scope: catalogId,
      revision: 0,
      grants: [
        {
          subject: { type: "user", id: member.id },
          actions: ["read", "update", "configure-deployment-spec"],
        },
      ],
    });
    const target = await createRestrictedEnvironment({
      organizationId: ctx.organizationId,
      userId: ctx.user.id,
      data: { name: "Destination" },
    });
    await grantEnvironmentDeployKinds({
      organizationId: ctx.organizationId,
      environmentId: target.id,
      userId: member.id,
      kinds: ["mcpRegistry"],
    });
    ctx.user = member;
    const listed = await ctx.app.inject(`/api/environments/${source.id}`);
    expect(listed.json().dependents[0].canReassign).toBe(true);
    const response = await ctx.app.inject({
      method: "DELETE",
      url: `/api/environments/${source.id}?targetEnvironmentId=${target.id}`,
    });
    expect(response.statusCode, response.body).toBe(403);
    expect(
      (await InternalMcpCatalogModel.findById(catalogId))?.environmentId,
    ).toBe(source.id);
    expect(await EnvironmentModel.findById(source.id)).not.toBeNull();
  });

  test("private names do not affect the order of visible dependents", async ({
    makeUser,
    makeMember,
    makeInternalMcpCatalog,
  }) => {
    const source = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Source",
    });
    const member = await makeUser();
    await makeMember(member.id, ctx.organizationId, { role: "member" });
    await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      environmentId: source.id,
      authorId: ctx.user.id,
      access: "personal",
      name: "A private name",
    });
    const visible = await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      environmentId: source.id,
      authorId: member.id,
      access: "personal",
      name: "B visible name",
    });
    ctx.user = member;
    const response = await ctx.app.inject(`/api/environments/${source.id}`);
    expect(
      response.json().dependents.map((item: { id: string | null }) => item.id),
    ).toEqual([visible.id, null]);
  });

  test("catalog move audits preserve API-key and impersonation identity", async ({
    makeInternalMcpCatalog,
    makeUser,
  }) => {
    const source = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Source",
    });
    const item = await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      environmentId: source.id,
    });
    const impersonator = await makeUser();
    ctx.app.addHook("preHandler", async (request) => {
      request.authMethod = "api_key";
      request.impersonatedBy = impersonator.id;
    });
    const response = await ctx.app.inject({
      method: "DELETE",
      url: `/api/environments/${source.id}?targetEnvironmentId=default`,
    });
    expect(response.statusCode, response.body).toBe(200);
    const { data } = await AuditLogModel.findPaginated({
      organizationId: ctx.organizationId,
      limit: 50,
      offset: 0,
    });
    expect(data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resourceId: item.id,
          actorId: ctx.user.id,
          actorType: "api_key",
          actorEmail: ctx.user.email,
          impersonatedBy: impersonator.id,
        }),
      ]),
    );
  });

  test("lists active top-level catalog items and moves them before deleting", async ({
    makeInternalMcpCatalog,
  }) => {
    const source = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Retiring",
    });
    const target = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Keep",
    });
    const first = await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      environmentId: source.id,
      name: "First",
    });
    const second = await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      environmentId: source.id,
      name: "Second",
    });
    const removed = await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      environmentId: source.id,
      name: "Removed",
    });
    await InternalMcpCatalogModel.delete(removed.id);

    const listed = await ctx.app.inject(`/api/environments/${source.id}`);
    expect(listed.statusCode).toBe(200);
    expect(listed.json().dependents).toEqual([
      {
        kind: "mcpServer",
        id: first.id,
        name: "First",
        canReassign: true,
        blockedReason: null,
        blockedCode: null,
      },
      {
        kind: "mcpServer",
        id: second.id,
        name: "Second",
        canReassign: true,
        blockedReason: null,
        blockedCode: null,
      },
    ]);
    const refused = await ctx.app.inject({
      method: "DELETE",
      url: `/api/environments/${source.id}`,
    });
    expect(refused.statusCode).toBe(409);
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: `/api/environments/${source.id}?targetEnvironmentId=${target.id}`,
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(await EnvironmentModel.findById(source.id)).toBeNull();
    expect(
      await EnvironmentModel.listAssignedCatalogItems(target.id),
    ).toMatchObject([
      { id: first.id, name: "First" },
      { id: second.id, name: "Second" },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const { data: audits } = await AuditLogModel.findPaginated({
      organizationId: ctx.organizationId,
      limit: 50,
      offset: 0,
    });
    expect(audits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "environment.deleted",
          resourceId: source.id,
          outcome: "success",
          before: expect.objectContaining({ id: source.id }),
          after: null,
        }),
        expect.objectContaining({
          action: "internalMcpCatalog.updated",
          resourceId: first.id,
          before: { environmentId: source.id },
          after: { environmentId: target.id },
        }),
        expect.objectContaining({
          action: "internalMcpCatalog.updated",
          resourceId: second.id,
          before: { environmentId: source.id },
          after: { environmentId: target.id },
        }),
      ]),
    );
  });

  test("can move to Default and still deletes an unused environment normally", async ({
    makeInternalMcpCatalog,
  }) => {
    const source = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Temporary",
    });
    const item = await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      environmentId: source.id,
    });
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: `/api/environments/${source.id}?targetEnvironmentId=default`,
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(
      (await InternalMcpCatalogModel.findById(item.id))?.environmentId,
    ).toBeNull();
    const unused = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Unused",
    });
    expect(
      (
        await ctx.app.inject({
          method: "DELETE",
          url: `/api/environments/${unused.id}`,
        })
      ).statusCode,
    ).toBe(200);
  });

  test("refuses the same environment and foreign or missing targets without moving items", async ({
    makeOrganization,
    makeInternalMcpCatalog,
  }) => {
    const source = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Source",
    });
    const otherOrg = await makeOrganization();
    const foreign = await EnvironmentModel.create({
      organizationId: otherOrg.id,
      name: "Foreign",
    });
    const item = await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      environmentId: source.id,
    });
    for (const [targetId, status] of [
      [source.id, 400],
      [foreign.id, 404],
      [crypto.randomUUID(), 404],
    ] as const) {
      const response = await ctx.app.inject({
        method: "DELETE",
        url: `/api/environments/${source.id}?targetEnvironmentId=${targetId}`,
      });
      expect(response.statusCode, response.body).toBe(status);
      expect(
        (await InternalMcpCatalogModel.findById(item.id))?.environmentId,
      ).toBe(source.id);
    }
    expect(
      (await ctx.app.inject(`/api/environments/${foreign.id}`)).statusCode,
    ).toBe(404);
  });

  test("does not reveal private names or move any items when a caller lacks update rights", async ({
    makeUser,
    makeMember,
    makeInternalMcpCatalog,
  }) => {
    const source = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Source",
    });
    const item = await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      environmentId: source.id,
      authorId: ctx.user.id,
      access: "personal",
      name: "Private entry",
    });
    const member = await makeUser();
    await makeMember(member.id, ctx.organizationId, { role: "member" });
    ctx.user = member;
    const listed = await ctx.app.inject(`/api/environments/${source.id}`);
    expect(listed.json().dependents).toEqual([
      {
        kind: "mcpServer",
        id: null,
        name: "MCP server you cannot view",
        canReassign: false,
        blockedReason: null,
        blockedCode: null,
      },
    ]);
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: `/api/environments/${source.id}?targetEnvironmentId=default`,
    });
    expect(deleted.statusCode).toBe(403);
    expect(
      (await InternalMcpCatalogModel.findById(item.id))?.environmentId,
    ).toBe(source.id);
    expect(await EnvironmentModel.findById(source.id)).not.toBeNull();
  });

  test("a readable item cannot be moved without update and deployment rights", async ({
    makeUser,
    makeMember,
    makeInternalMcpCatalog,
  }) => {
    const source = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Source",
    });
    const item = await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      environmentId: source.id,
      name: "Shared entry",
    });
    const member = await makeUser();
    await makeMember(member.id, ctx.organizationId, { role: "member" });
    ctx.user = member;
    expect(
      (await ctx.app.inject(`/api/environments/${source.id}`)).json()
        .dependents,
    ).toEqual([
      {
        kind: "mcpServer",
        id: item.id,
        name: item.name,
        canReassign: false,
        blockedReason: null,
        blockedCode: null,
      },
    ]);
    expect(
      (
        await ctx.app.inject({
          method: "DELETE",
          url: `/api/environments/${source.id}?targetEnvironmentId=default`,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      await EnvironmentModel.listAssignedCatalogItems(source.id),
    ).toHaveLength(1);
  });

  test("refuses a destination without deployment permission", async ({
    makeInternalMcpCatalog,
    makeUser,
    makeMember,
  }) => {
    const source = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Source",
    });
    const target = await createRestrictedEnvironment({
      organizationId: ctx.organizationId,
      data: { name: "Restricted" },
    });
    await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      environmentId: source.id,
    });
    const member = await makeUser();
    await makeMember(member.id, ctx.organizationId, { role: "member" });
    ctx.user = member;
    const response = await ctx.app.inject({
      method: "DELETE",
      url: `/api/environments/${source.id}?targetEnvironmentId=${target.id}`,
    });
    expect(response.statusCode, response.body).toBe(403);
    expect(await EnvironmentModel.findById(source.id)).not.toBeNull();
    expect(
      await EnvironmentModel.listAssignedCatalogItems(source.id),
    ).toHaveLength(1);
  });

  test("keeps the environment when the destination refuses a catalog URL", async ({
    makeInternalMcpCatalog,
  }) => {
    const source = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Source",
    });
    const target = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "No egress",
      networkPolicy: {
        egressMode: "off",
        domainPreset: "none",
        allowedDomains: [],
        allowedCidrs: [],
      },
    });
    const item = await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      environmentId: source.id,
    });
    const response = await ctx.app.inject({
      method: "DELETE",
      url: `/api/environments/${source.id}?targetEnvironmentId=${target.id}`,
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(await EnvironmentModel.findById(source.id)).not.toBeNull();
    expect(
      await EnvironmentModel.listAssignedCatalogItems(source.id),
    ).toMatchObject([{ id: item.id, name: item.name }]);
  });

  test("checks every item against the destination and moves nothing when one is refused", async ({
    makeInternalMcpCatalog,
  }) => {
    const source = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Source",
    });
    const target = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Limited",
      networkPolicy: {
        egressMode: "restricted",
        domainPreset: "none",
        allowedDomains: ["allowed.example.com"],
        allowedCidrs: [],
      },
    });
    const allowed = await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      environmentId: source.id,
      name: "First entry",
      serverUrl: "https://allowed.example.com/mcp",
    });
    const refused = await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      environmentId: source.id,
      name: "Second entry",
      serverUrl: "https://other.example.com/mcp",
    });

    const checked = await ctx.app.inject(
      `/api/environments/${source.id}?targetEnvironmentId=${target.id}`,
    );
    expect(checked.statusCode).toBe(200);
    expect(checked.json().dependents).toEqual([
      expect.objectContaining({ id: allowed.id, blockedReason: null }),
      expect.objectContaining({
        id: refused.id,
        blockedReason: expect.stringContaining("other.example.com"),
      }),
    ]);

    const response = await ctx.app.inject({
      method: "DELETE",
      url: `/api/environments/${source.id}?targetEnvironmentId=${target.id}`,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("Nothing was moved");
    expect(await EnvironmentModel.findById(source.id)).not.toBeNull();
    expect(await EnvironmentModel.listAssignedCatalogItems(target.id)).toEqual(
      [],
    );
    expect(
      (await EnvironmentModel.listAssignedCatalogItems(source.id)).map(
        (item) => item.id,
      ),
    ).toEqual([allowed.id, refused.id]);
  });

  test("moves agents, gateways, skills and knowledge connectors too, and drops the environment's usage limits", async ({
    makeAgent,
    makeSkill,
    makeKnowledgeBase,
    makeKnowledgeBaseConnector,
  }) => {
    const source = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Retiring",
    });
    const target = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "Keep",
    });
    const agent = await makeAgent({
      organizationId: ctx.organizationId,
      name: "Triage",
      agentType: "agent",
      environmentId: source.id,
    });
    const gateway = await makeAgent({
      organizationId: ctx.organizationId,
      name: "Edge",
      agentType: "mcp_gateway",
      environmentId: source.id,
    });
    const skill = await makeSkill(ctx.organizationId, {
      name: "runbook",
      environmentIds: [source.id],
      access: "org",
    });
    const knowledgeBase = await makeKnowledgeBase(ctx.organizationId);
    const connector = await makeKnowledgeBaseConnector(
      knowledgeBase.id,
      ctx.organizationId,
      { name: "Docs", environmentId: source.id },
    );
    await LimitModel.create({
      entityType: "environment",
      entityId: source.id,
      limitType: "token_cost",
      limitValue: 100,
    });

    const listed = await ctx.app.inject(
      `/api/environments/${source.id}?targetEnvironmentId=${target.id}`,
    );
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().usageLimitCount).toBe(1);
    expect(
      listed
        .json()
        .dependents.map((d: { kind: string; id: string }) => [d.kind, d.id]),
    ).toEqual(
      expect.arrayContaining([
        ["agent", agent.id],
        ["mcpGateway", gateway.id],
        ["skill", skill.id],
        ["knowledgeConnector", connector.id],
      ]),
    );

    const refused = await ctx.app.inject({
      method: "DELETE",
      url: `/api/environments/${source.id}`,
    });
    expect(refused.statusCode).toBe(409);

    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: `/api/environments/${source.id}?targetEnvironmentId=${target.id}`,
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(await EnvironmentModel.findById(source.id)).toBeNull();
    expect((await AgentModel.findById(agent.id))?.environmentId).toBe(
      target.id,
    );
    expect((await AgentModel.findById(gateway.id))?.environmentId).toBe(
      target.id,
    );
    expect(
      (await SkillEnvironmentModel.getEnvironmentIdsForSkills([skill.id])).get(
        skill.id,
      ),
    ).toEqual([target.id]);
    expect(
      (await KnowledgeBaseConnectorModel.findById(connector.id))?.environmentId,
    ).toBe(target.id);
    expect(await EnvironmentModel.countUsageLimits(source.id)).toBe(0);
  });
});
