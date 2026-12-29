import EnvironmentModel from "@/models/environment";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import InternalMcpCatalogSharedEnvironmentModel from "@/models/internal-mcp-catalog-shared-environment";
import McpServerModel from "@/models/mcp-server";
import ToolModel from "@/models/tool";
import { expect, test } from "@/test";
import { catalogVisibleInEnvironment } from "./environment-isolation";

/**
 * An MCP server shared with further environments is usable from its home
 * environment and from each of those, and from nowhere else. Sharing is per
 * server and opt-in: a server with no shares behaves as before.
 */

async function threeEnvironments(organizationId: string) {
  const [home, shared, sealed] = await Promise.all(
    ["home", "shared", "sealed"].map((name) =>
      EnvironmentModel.create({ organizationId, name }),
    ),
  );
  return { home, shared, sealed };
}

test("an agent in a shared environment sees and resolves the server's tools; other environments do not", async ({
  makeOrganization,
  makeAgent,
  makeInternalMcpCatalog,
  makeTool,
  makeAgentTool,
}) => {
  const org = await makeOrganization();
  const { home, shared, sealed } = await threeEnvironments(org.id);
  const catalog = await makeInternalMcpCatalog({
    organizationId: org.id,
    environmentId: home.id,
  });
  const tool = await makeTool({ catalogId: catalog.id });
  await InternalMcpCatalogSharedEnvironmentModel.replace({
    catalogId: catalog.id,
    environmentIds: [shared.id],
  });

  const namesFor = async (environmentId: string | null) => {
    const agent = await makeAgent({ organizationId: org.id, environmentId });
    await makeAgentTool(agent.id, tool.id);
    return {
      listed: (await ToolModel.getMcpToolsByAgent(agent.id)).map(
        (row) => row.name,
      ),
      resolved: (
        await ToolModel.getMcpToolsAssignedToAgent([tool.name], agent.id)
      ).map((row) => row.toolName),
    };
  };

  for (const environmentId of [home.id, shared.id]) {
    const { listed, resolved } = await namesFor(environmentId);
    expect(listed).toContain(tool.name);
    expect(resolved).toContain(tool.name);
  }
  // Neither an environment the server was not shared with, nor Default.
  for (const environmentId of [sealed.id, null]) {
    const { listed, resolved } = await namesFor(environmentId);
    expect(listed).not.toContain(tool.name);
    expect(resolved).not.toContain(tool.name);
  }
});

test("removing a share takes the server's tools away from that environment", async ({
  makeOrganization,
  makeAgent,
  makeInternalMcpCatalog,
  makeTool,
  makeAgentTool,
}) => {
  const org = await makeOrganization();
  const { home, shared } = await threeEnvironments(org.id);
  const catalog = await makeInternalMcpCatalog({
    organizationId: org.id,
    environmentId: home.id,
  });
  const tool = await makeTool({ catalogId: catalog.id });
  const agent = await makeAgent({
    organizationId: org.id,
    environmentId: shared.id,
  });
  await makeAgentTool(agent.id, tool.id);
  const listed = async () =>
    (await ToolModel.getMcpToolsByAgent(agent.id)).map((row) => row.name);

  await InternalMcpCatalogSharedEnvironmentModel.replace({
    catalogId: catalog.id,
    environmentIds: [shared.id],
  });
  expect(await listed()).toContain(tool.name);

  await InternalMcpCatalogSharedEnvironmentModel.replace({
    catalogId: catalog.id,
    environmentIds: [],
  });
  expect(await listed()).not.toContain(tool.name);
});

test("deleting an environment removes the shares with it and leaves the server in place", async ({
  makeOrganization,
  makeInternalMcpCatalog,
}) => {
  const org = await makeOrganization();
  const { home, shared, sealed } = await threeEnvironments(org.id);
  const catalog = await makeInternalMcpCatalog({
    organizationId: org.id,
    environmentId: home.id,
  });
  await InternalMcpCatalogSharedEnvironmentModel.replace({
    catalogId: catalog.id,
    environmentIds: [shared.id, sealed.id],
  });

  await EnvironmentModel.delete(shared.id, org.id);

  expect(
    await InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIds(
      catalog.id,
    ),
  ).toEqual([sealed.id]);
  expect(
    (await InternalMcpCatalogModel.findById(catalog.id))?.environmentId,
  ).toBe(home.id);
});

test("catalog and deployment listings for an environment include servers shared with it", async ({
  makeOrganization,
  makeInternalMcpCatalog,
  makeMcpServer,
}) => {
  const org = await makeOrganization();
  const { home, shared, sealed } = await threeEnvironments(org.id);
  const catalog = await makeInternalMcpCatalog({
    organizationId: org.id,
    environmentId: home.id,
  });
  const server = await makeMcpServer({ catalogId: catalog.id });
  await InternalMcpCatalogSharedEnvironmentModel.replace({
    catalogId: catalog.id,
    environmentIds: [shared.id],
  });

  const catalogIdsIn = async (environmentId: string | null) =>
    (
      await InternalMcpCatalogModel.findAll({
        expandSecrets: false,
        isAdmin: true,
        organizationId: org.id,
        environmentId,
      })
    ).map((item) => item.id);
  const serverIdsIn = async (environmentId: string | null) =>
    (await McpServerModel.findAll(undefined, true, org.id, environmentId)).map(
      (row) => row.id,
    );

  expect(await catalogIdsIn(shared.id)).toContain(catalog.id);
  expect(await serverIdsIn(shared.id)).toContain(server.id);
  for (const environmentId of [sealed.id, null]) {
    expect(await catalogIdsIn(environmentId)).not.toContain(catalog.id);
    expect(await serverIdsIn(environmentId)).not.toContain(server.id);
  }

  // The list carries the set, for the registry and the tool pickers.
  const listed = (
    await InternalMcpCatalogModel.findAll({
      expandSecrets: false,
      isAdmin: true,
      organizationId: org.id,
    })
  ).find((item) => item.id === catalog.id);
  expect(listed?.sharedEnvironmentIds).toEqual([shared.id]);
});

test("an app in an environment a server is shared with may use it; apps elsewhere may not", async ({
  makeOrganization,
  makeInternalMcpCatalog,
  makeTool,
}) => {
  const org = await makeOrganization();
  const { home, shared, sealed } = await threeEnvironments(org.id);
  const catalog = await makeInternalMcpCatalog({
    organizationId: org.id,
    environmentId: home.id,
  });
  const tool = await makeTool({ catalogId: catalog.id });
  await InternalMcpCatalogSharedEnvironmentModel.replace({
    catalogId: catalog.id,
    environmentIds: [shared.id],
  });

  // Apps accept their own environment's tools plus Default's. A share with one
  // named environment must not turn the server into a Default one.
  expect(await ToolModel.isToolInEnvironmentOrDefault(tool.id, shared.id)).toBe(
    true,
  );
  expect(await ToolModel.isToolInEnvironmentOrDefault(tool.id, sealed.id)).toBe(
    false,
  );
  expect(await ToolModel.isToolInEnvironmentOrDefault(tool.id, null)).toBe(
    false,
  );
});

test("catalogVisibleInEnvironment: home and shared environments only, never Default by sharing", () => {
  const catalog = {
    id: crypto.randomUUID(),
    environmentId: "home",
    sharedEnvironmentIds: ["shared"],
  };
  expect(catalogVisibleInEnvironment(catalog, "home")).toBe(true);
  expect(catalogVisibleInEnvironment(catalog, "shared")).toBe(true);
  expect(catalogVisibleInEnvironment(catalog, "sealed")).toBe(false);
  expect(catalogVisibleInEnvironment(catalog, null)).toBe(false);
});
