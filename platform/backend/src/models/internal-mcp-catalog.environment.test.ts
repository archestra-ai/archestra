import { EnvironmentModel, InternalMcpCatalogModel } from "@/models";
import { describe, expect, test } from "@/test";

describe("catalog environment assignment", () => {
  test("conditional moves do not overwrite a concurrent reassignment", async ({
    makeOrganization,
    makeInternalMcpCatalog,
  }) => {
    const organization = await makeOrganization();
    const source = await EnvironmentModel.create({
      organizationId: organization.id,
      name: "Source",
    });
    const concurrent = await EnvironmentModel.create({
      organizationId: organization.id,
      name: "Concurrent",
    });
    const item = await makeInternalMcpCatalog({
      organizationId: organization.id,
      environmentId: source.id,
    });
    await InternalMcpCatalogModel.update(item.id, {
      environmentId: concurrent.id,
    });
    expect(
      await InternalMcpCatalogModel.update(item.id, {
        environmentId: null,
        expectedEnvironmentId: source.id,
      }),
    ).toBeNull();
    expect(
      (await InternalMcpCatalogModel.findById(item.id))?.environmentId,
    ).toBe(concurrent.id);
    const moved = await InternalMcpCatalogModel.update(item.id, {
      environmentId: source.id,
      expectedEnvironmentId: concurrent.id,
    });
    expect(moved?.environmentId).toBe(source.id);
  });
  test("create persists environmentId and delete nulls it", async ({
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const env = await EnvironmentModel.create({
      organizationId: org.id,
      name: "Production",
    });

    const item = await InternalMcpCatalogModel.create(
      {
        name: "my-server",
        serverType: "remote",
        serverUrl: "https://api.example.com/mcp/",
        scope: "org",
        environmentId: env.id,
      },
      { organizationId: org.id, authorId: user.id },
    );
    expect(item.environmentId).toBe(env.id);

    await EnvironmentModel.delete(env.id, org.id);
    const reloaded = await InternalMcpCatalogModel.findById(item.id);
    expect(reloaded?.environmentId).toBeNull();
  });
});
