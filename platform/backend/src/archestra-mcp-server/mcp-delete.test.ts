import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import { InternalMcpCatalogModel, McpServerModel } from "@/models";
import { beforeEach, describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const call = (tool: string, id: string, context: ArchestraContext) =>
  executeArchestraTool(
    `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${tool}`,
    { id },
    context,
  );

describe("MCP delete tools", () => {
  let organizationId: string;
  let adminId: string;
  let adminContext: ArchestraContext;
  let memberContext: ArchestraContext;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    const org = await makeOrganization();
    organizationId = org.id;
    const admin = await makeUser();
    const member = await makeUser();
    adminId = admin.id;
    await makeMember(admin.id, org.id, { role: "admin" });
    await makeMember(member.id, org.id, { role: "member" });
    const agent = await makeAgent({ organizationId: org.id });
    const base = {
      agent: { id: agent.id, name: agent.name },
      organizationId: org.id,
    };
    adminContext = { ...base, userId: admin.id };
    memberContext = { ...base, userId: member.id };
  });

  const makeOwnedServer = async (
    makeInternalMcpCatalog: (o: object) => Promise<{ id: string }>,
    makeMcpServer: (o: object) => Promise<{ id: string }>,
  ) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      authorId: adminId,
      serverType: "remote",
    });
    return makeMcpServer({
      catalogId: catalog.id,
      ownerId: adminId,
      scope: "personal",
      serverType: "remote",
    });
  };

  test("an owner uninstalls their MCP server and it moves to the trash", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const server = await makeOwnedServer(makeInternalMcpCatalog, makeMcpServer);

    const result = await call("uninstall_mcp_server", server.id, adminContext);

    expect(result.structuredContent).toEqual({ success: true, id: server.id });
    expect(await McpServerModel.findById(server.id)).toBeNull();
  });

  test("a member cannot uninstall someone else's MCP server", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const server = await makeOwnedServer(makeInternalMcpCatalog, makeMcpServer);

    const result = await call("uninstall_mcp_server", server.id, memberContext);

    expect(result.isError).toBe(true);
    expect(await McpServerModel.findById(server.id)).not.toBeNull();
  });

  test("an admin deletes a registry entry with its installations", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      authorId: adminId,
      serverType: "remote",
    });
    const server = await makeMcpServer({
      catalogId: catalog.id,
      ownerId: adminId,
      scope: "personal",
      serverType: "remote",
    });

    const result = await call(
      "delete_mcp_registry_entry",
      catalog.id,
      adminContext,
    );

    expect(result.structuredContent).toEqual({ success: true, id: catalog.id });
    expect(
      await InternalMcpCatalogModel.findById(catalog.id, {
        expandSecrets: false,
      }),
    ).toBeNull();
    expect(await McpServerModel.findById(server.id)).toBeNull();
  });

  test("a member cannot delete a registry entry they may only use", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      authorId: adminId,
      serverType: "remote",
    });

    const result = await call(
      "delete_mcp_registry_entry",
      catalog.id,
      memberContext,
    );

    expect(result.isError).toBe(true);
    expect(
      await InternalMcpCatalogModel.findById(catalog.id, {
        expandSecrets: false,
      }),
    ).not.toBeNull();
  });
});
