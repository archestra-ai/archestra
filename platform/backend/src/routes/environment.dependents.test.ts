import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AuditLogModel from "@/models/audit-log";
import EnvironmentModel from "@/models/environment";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import McpServerModel from "@/models/mcp-server";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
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
      { id: null, name: "Catalog item you cannot view", canReassign: false },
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
      { id: server?.catalogId, name: app.name, canReassign: false },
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
      { id: first.id, name: "First", canReassign: true },
      { id: second.id, name: "Second", canReassign: true },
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
      { id: null, name: "Catalog item you cannot view", canReassign: false },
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
    ).toEqual([{ id: item.id, name: item.name, canReassign: false }]);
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

  test("a failed move retains the environment and lists only the remaining items for retry", async ({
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
    const moved = await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      environmentId: source.id,
      name: "First entry",
      serverUrl: "https://allowed.example.com/mcp",
    });
    const remaining = await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      environmentId: source.id,
      name: "Second entry",
      serverUrl: "https://other.example.com/mcp",
    });
    const response = await ctx.app.inject({
      method: "DELETE",
      url: `/api/environments/${source.id}?targetEnvironmentId=${target.id}`,
    });
    expect(response.statusCode).toBe(400);
    expect(await EnvironmentModel.findById(source.id)).not.toBeNull();
    expect(
      await EnvironmentModel.listAssignedCatalogItems(target.id),
    ).toMatchObject([{ id: moved.id, name: moved.name }]);
    expect(
      (await ctx.app.inject(`/api/environments/${source.id}`)).json()
        .dependents,
    ).toEqual([{ id: remaining.id, name: remaining.name, canReassign: true }]);
  });
});
