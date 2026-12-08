import { PLAYWRIGHT_MCP_CATALOG_ID } from "@archestra/shared";
import { EnvironmentModel } from "@/models";
import PlaywrightRuntimeModel from "@/models/playwright-runtime";
import environmentRoutes from "@/routes/environment";
import { describe, expect, test } from "@/test";
import { useRouteTestApp } from "@/test/route-test-app";

describe("GET /api/environments/playwright-browsers", () => {
  const ctx = useRouteTestApp(environmentRoutes);

  test("lists the browser each environment's agents use, Default first", async ({
    makeInternalMcpCatalog,
    makeOrganization,
  }) => {
    const staging = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "staging",
    });
    const other = await makeOrganization();
    await EnvironmentModel.create({
      organizationId: other.id,
      name: "Other organization",
    });
    await makeInternalMcpCatalog({
      id: PLAYWRIGHT_MCP_CATALOG_ID,
      organizationId: null,
      name: "microsoft__playwright-mcp",
      serverType: "local",
    });
    await PlaywrightRuntimeModel.reconcileAll();

    const response = await ctx.app.inject(
      "/api/environments/playwright-browsers",
    );

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([
      {
        environmentId: null,
        serverId: (await PlaywrightRuntimeModel.findForEnvironment(null))?.id,
      },
      {
        environmentId: staging.id,
        serverId: (await PlaywrightRuntimeModel.findForEnvironment(staging.id))
          ?.id,
      },
    ]);
    expect(response.json()[1].serverId).toEqual(expect.any(String));
  });

  test("keeps every environment but names no browser before one is provisioned", async () => {
    const staging = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "staging",
    });

    const response = await ctx.app.inject(
      "/api/environments/playwright-browsers",
    );

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([
      { environmentId: null, serverId: null },
      { environmentId: staging.id, serverId: null },
    ]);
  });
});
