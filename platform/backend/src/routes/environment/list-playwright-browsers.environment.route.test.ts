import { PLAYWRIGHT_MCP_CATALOG_ID } from "@archestra/shared";
import { EnvironmentModel, OrganizationModel } from "@/models";
import PlaywrightRuntimeModel from "@/models/playwright-runtime";
import environmentRoutes from "@/routes/environment";
import { SRE_ENVIRONMENT_ID } from "@/services/sre-agent/definition";
import { describe, expect, test } from "@/test";
import { useRouteTestApp } from "@/test/route-test-app";

describe("GET /api/environments/playwright-browsers", () => {
  const ctx = useRouteTestApp(environmentRoutes);

  test("lists the browser each environment's agents use, Default first and SRE left out", async ({
    makeInternalMcpCatalog,
    makeOrganization,
  }) => {
    const staging = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "staging",
    });
    await EnvironmentModel.create({
      id: SRE_ENVIRONMENT_ID,
      organizationId: ctx.organizationId,
      name: "SRE",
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

  test("keeps every environment but names no browser while browsers are turned off", async ({
    makeInternalMcpCatalog,
  }) => {
    const staging = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: "staging",
    });
    await makeInternalMcpCatalog({
      id: PLAYWRIGHT_MCP_CATALOG_ID,
      organizationId: null,
      name: "microsoft__playwright-mcp",
      serverType: "local",
    });
    await PlaywrightRuntimeModel.reconcileAll();
    await OrganizationModel.patch(ctx.organizationId, {
      playwrightMcpEnabled: false,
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
