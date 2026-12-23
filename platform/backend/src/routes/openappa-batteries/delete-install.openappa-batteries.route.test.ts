import { ADMIN_ROLE_NAME, ARCHESTRA_MCP_CATALOG_ID } from "@archestra/shared";
import config from "@/config";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaPolicyTestsModel from "@/models/openappa-policy-tests";
import ToolModel from "@/models/tool";
import { afterEach, beforeEach, expect, test } from "@/test";
import routes from "./openappa-batteries.routes";

let app: FastifyInstanceWithZod;
let organizationId: string;

beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
  organizationId = (await makeOrganization()).id;
  const user = await makeUser();
  await makeMember(user.id, organizationId, { role: ADMIN_ROLE_NAME });
  config.openappa.enabled = true;
  await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
  app = createFastifyInstance();
  app.addHook("onRequest", async (request) => {
    Object.assign(request, { user, organizationId });
  });
  await app.register(routes);
});
afterEach(async () => {
  await app.close();
});

test.each(["battery-installs", "battery-includes"] as const)(
  "detaching a battery through %s removes its validation and keeps the others",
  async (route) => {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "docs",
        serverType: "remote",
        serverUrl: "https://docs.example.com/mcp",
        scope: "org",
      },
      { organizationId },
    );
    await ToolModel.createToolIfNotExists({
      name: "docs__microsoft_docs_search",
      description: "search",
      parameters: {},
      catalogId: catalog.id,
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/openappa/battery-installs",
      payload: { batteryName: "microsoft-learn", catalogId: catalog.id },
    });
    expect(created.statusCode, created.body).toBe(200);
    const content = "mcp/docs/microsoft_docs_search {}\nexpect allow\n";
    const kept = { path: "traces/our-own.appa", content };
    await OpenAppaPolicyTestsModel.saveLocal({
      organizationId,
      files: [{ path: "traces/docs-microsoft-learn.appa", content }, kept],
      expectedVersion: "empty",
    });

    const batteries = (
      await app.inject({ method: "GET", url: "/api/openappa/batteries" })
    ).json() as { name: string; installs: { id: string }[] }[];
    const install = batteries.find((one) => one.name === "microsoft-learn")
      ?.installs[0];
    const detached = await app.inject({
      method: "DELETE",
      url: `/api/openappa/${route}/${
        route === "battery-installs" ? install?.id : "microsoft-learn"
      }`,
    });
    expect(detached.statusCode, detached.body).toBe(200);
    expect(
      (await OpenAppaPolicyTestsModel.find(organizationId))?.files,
    ).toEqual([kept]);
  },
);
