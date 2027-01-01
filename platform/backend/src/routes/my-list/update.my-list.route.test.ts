import type { ResourcePermissionGrant } from "@archestra/shared";
import { MEMBER_ROLE_NAME } from "@archestra/shared";
import db, { schema, withDbTransaction } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import McpServerModel from "@/models/mcp-server";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ResourcePermissionSubjectModel from "@/models/resource-permission-subject";
import { uninstallMcpServer } from "@/services/mcp-server-uninstall";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";

describe("my list", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;
  let teamId: string;
  let otherTeamId: string;
  let authorId: string;

  beforeEach(
    async ({
      makeOrganization,
      makeUser,
      makeMember,
      makeTeam,
      makeTeamMember,
    }) => {
      organizationId = (await makeOrganization()).id;
      user = await makeUser();
      const author = await makeUser();
      authorId = author.id;
      await makeMember(user.id, organizationId, { role: MEMBER_ROLE_NAME });
      await makeMember(author.id, organizationId, { role: MEMBER_ROLE_NAME });
      teamId = (await makeTeam(organizationId, author.id)).id;
      otherTeamId = (await makeTeam(organizationId, author.id)).id;
      await makeTeamMember(teamId, user.id);

      app = createFastifyInstance();
      app.addHook("onRequest", async (request) => {
        Object.assign(request, { organizationId, user });
      });
      const { default: myListRoutes } = await import("./my-list.routes");
      const { default: agentCatalogRoutes } =
        await import("../agent-catalog/agent-catalog.routes");
      await app.register(myListRoutes);
      await app.register(agentCatalogRoutes);
    },
  );

  afterEach(async () => {
    await app.close();
  });

  const share = (scope: string, grants: ResourcePermissionGrant[]) =>
    withDbTransaction((tx) =>
      ResourcePermissionPolicyModel.upsertGrants({
        tx,
        organizationId,
        resource: "agent",
        scope,
        grants,
      }),
    );
  const teamGrant = (
    promotion?: "suggested" | "required",
    id = teamId,
  ): ResourcePermissionGrant => ({
    subject: { type: "team", id },
    actions: ["read", "use"],
    ...(promotion && { promotion }),
  });
  const put = (id: string, inList: boolean) =>
    app.inject({
      method: "PUT",
      url: `/api/my-list/agent/${id}`,
      payload: { inList },
    });
  const items = async () =>
    (await app.inject({ method: "GET", url: "/api/my-list" })).json();
  const listed = async (list: string) => {
    const response = await app.inject({
      method: "GET",
      url: `/api/agent-catalog?list=${list}&sortBy=name&sortDirection=asc`,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response
      .json()
      .data.map((row: { value: { name: string } }) => row.value.name);
  };

  test("a shared agent joins the list only once added, and leaves it again", async ({
    makeAgent,
  }) => {
    await makeAgent({
      organizationId,
      agentType: "agent",
      authorId: user.id,
      name: "a mine",
    });
    const shared = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId,
      name: "b shared",
    });
    await share(shared.id, [teamGrant()]);
    expect(await listed("mine")).toEqual(["a mine"]);
    expect(await listed("others")).toEqual(["b shared"]);
    expect(await listed("new")).toEqual([]);

    expect((await put(shared.id, true)).json()).toEqual([
      { resource: "agent", id: shared.id, state: "added" },
    ]);
    expect(await listed("mine")).toEqual(["a mine", "b shared"]);
    expect(await listed("others")).toEqual([]);

    expect((await put(shared.id, false)).json()).toEqual([]);
    expect(await listed("mine")).toEqual(["a mine"]);
  });

  test("a suggested agent is new until it is dismissed, and can be added later", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId,
      name: "suggested",
    });
    await share(agent.id, [teamGrant("suggested")]);
    expect(await items()).toEqual([
      { resource: "agent", id: agent.id, state: "new" },
    ]);
    expect(await listed("new")).toEqual(["suggested"]);
    expect(await listed("mine")).toEqual([]);

    expect((await put(agent.id, false)).json()).toEqual([]);
    expect(await listed("new")).toEqual([]);
    expect(await listed("others")).toEqual(["suggested"]);

    await put(agent.id, true);
    expect(await listed("mine")).toEqual(["suggested"]);
  });

  test("a required agent is in the list and can't be removed", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId,
      name: "required",
    });
    // Dismissed as a suggestion first: requiring it wins.
    await share(agent.id, [teamGrant("suggested")]);
    await put(agent.id, false);
    await share(agent.id, [
      teamGrant("required"),
      {
        subject: { type: "organization", id: "*" },
        actions: ["read", "use"],
        promotion: "suggested",
      },
    ]);
    expect(await items()).toEqual([
      { resource: "agent", id: agent.id, state: "required" },
    ]);
    expect(await listed("mine")).toEqual(["required"]);
    expect(await listed("new")).toEqual([]);

    const response = await put(agent.id, false);
    expect(response.statusCode).toBe(403);
    expect(await listed("mine")).toEqual(["required"]);
  });

  test("another team's promotion and an unreadable agent do nothing", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId,
      name: "theirs",
    });
    await share(agent.id, [teamGrant("required", otherTeamId)]);
    expect(await items()).toEqual([]);
    expect(await listed("mine")).toEqual([]);
    expect((await put(agent.id, true)).statusCode).toBe(403);
    expect(await items()).toEqual([]);
  });

  test("losing access drops an added agent from the list", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId,
      name: "revoked",
    });
    await share(agent.id, [teamGrant()]);
    await put(agent.id, true);
    await share(agent.id, []);
    expect(await listed("mine")).toEqual([]);
    expect(await items()).toEqual([]);
  });

  test("an MCP server they installed is in the list until they uninstall it", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const entry = await makeInternalMcpCatalog({ organizationId, authorId });
    await withDbTransaction((tx) =>
      ResourcePermissionPolicyModel.upsertGrants({
        tx,
        organizationId,
        resource: "mcpRegistry",
        scope: entry.id,
        grants: [teamGrant("suggested")],
      }),
    );
    const inMine = async () => {
      const principal = await ResourcePermissionSubjectModel.resolvePrincipal({
        organizationId,
        userId: user.id,
      });
      const condition = ResourcePermissionPolicyModel.accessRelationCondition({
        organizationId,
        resource: "mcpRegistry",
        scopeColumn: schema.internalMcpCatalogTable.id,
        ownerColumn: schema.internalMcpCatalogTable.authorId,
        userId: user.id,
        subjects: principal.subjects,
        list: "mine",
      });
      const rows = await db
        .select({ id: schema.internalMcpCatalogTable.id })
        .from(schema.internalMcpCatalogTable)
        .where(condition);
      return rows.some(({ id }) => id === entry.id);
    };
    const state = { resource: "mcpRegistry", id: entry.id };
    expect(await items()).toEqual([{ ...state, state: "new" }]);

    // A colleague's install says nothing about the reader's list.
    await makeMcpServer({ catalogId: entry.id, ownerId: authorId });
    expect(await inMine()).toBe(false);

    const install = () =>
      McpServerModel.create({
        name: "mine",
        catalogId: entry.id,
        serverType: "remote",
        ownerId: user.id,
        userId: user.id,
      });
    const first = await install();
    expect(await items()).toEqual([{ ...state, state: "added" }]);
    expect(await inMine()).toBe(true);

    // Lost without the reader uninstalling it: still listed, to install again.
    await McpServerModel.delete(first.id);
    expect(await items()).toEqual([{ ...state, state: "added" }]);
    expect(await inMine()).toBe(true);

    const second = await install();
    await uninstallMcpServer({
      id: second.id,
      organizationId,
      userId: user.id,
    });
    expect(await items()).toEqual([{ ...state, state: "new" }]);
    expect(await inMine()).toBe(false);
  });

  test("the reader's own agent can't be taken out", async ({ makeAgent }) => {
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId: user.id,
    });
    await share(agent.id, [
      { subject: { type: "user", id: user.id }, actions: ["read", "use"] },
    ]);
    expect((await put(agent.id, false)).statusCode).toBe(400);
  });
});
