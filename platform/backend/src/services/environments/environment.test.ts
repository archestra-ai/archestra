import {
  ENVIRONMENT_DEPLOY_KINDS,
  type EnvironmentDeployKind,
  PLAYWRIGHT_MCP_CATALOG_ID,
} from "@archestra/shared";
import { describe, expect, vi } from "vitest";
import { daggerEnvironmentRuntimeManager } from "@/k8s/dagger-environment-runtime/manager";
import {
  EnvironmentModel,
  InternalMcpCatalogModel,
  OrganizationModel,
  PlaywrightRuntimeModel,
} from "@/models";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import {
  assertCanAssignEnvironment,
  assertValuesMatchEnvironmentRegex,
  createEnvironment,
  deleteEnvironment,
  listEnvironments,
  resolveDefaultEnvironmentForNewResource,
  updateEnvironment,
  updateEnvironmentResourceDefaults,
} from "@/services/environments/environment";
import { test } from "@/test";
import {
  createRestrictedEnvironment,
  grantEnvironmentDeployKinds,
  grantEnvironmentUse,
} from "@/test/environments";

const MISSING_ID = "00000000-0000-0000-0000-000000000000";

/** These cases assert listing shape, not deploy authority. */
const LISTER_ID = "00000000-0000-0000-0000-0000000000ff";

describe("EnvironmentService", () => {
  test("createEnvironment rejects duplicate names with 409", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    await createEnvironment({ organizationId: org.id, data: { name: "Prod" } });
    await expect(
      createEnvironment({ organizationId: org.id, data: { name: "Prod" } }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  // Two saves can both pass the name check before either writes. The second
  // check, made under the organization's row lock, sees the winner. A writer
  // that does not take the lock is still stopped by the unique index, and the
  // loser must get the check's answer either way.
  describe("a save that loses a race for a name", () => {
    const taken = {
      statusCode: 409,
      message: "An environment with this name already exists.",
    };

    /** The next `checks` name checks see no environments, as if the winner had not committed yet. */
    function blindNameChecks(checks: 1 | 2) {
      const listing = vi.spyOn(EnvironmentModel, "listNames");
      for (let i = 0; i < checks; i++) listing.mockResolvedValueOnce([]);
      return listing;
    }

    test.for([
      { checks: 1, stoppedBy: "the check under the lock" },
      { checks: 2, stoppedBy: "the unique index" },
    ] as const)(
      "a create stopped by $stoppedBy answers 409 with the name sentence",
      async ({ checks }, { makeOrganization }) => {
        const org = await makeOrganization();
        await createEnvironment({
          organizationId: org.id,
          data: { name: "Prod" },
        });
        const listing = blindNameChecks(checks);

        await expect(
          createEnvironment({ organizationId: org.id, data: { name: "Prod" } }),
        ).rejects.toMatchObject(taken);
        listing.mockRestore();
        expect(await EnvironmentModel.listNames(org.id)).toHaveLength(1);
      },
    );

    test.for([
      { checks: 1, stoppedBy: "the check under the lock" },
      { checks: 2, stoppedBy: "the unique index" },
    ] as const)(
      "a rename stopped by $stoppedBy answers 409 and keeps the old name",
      async ({ checks }, { makeOrganization }) => {
        const org = await makeOrganization();
        await createEnvironment({
          organizationId: org.id,
          data: { name: "Prod" },
        });
        const staging = await createEnvironment({
          organizationId: org.id,
          data: { name: "Staging" },
        });
        const listing = blindNameChecks(checks);

        await expect(
          updateEnvironment({
            id: staging.id,
            organizationId: org.id,
            data: { name: "Prod" },
          }),
        ).rejects.toMatchObject(taken);
        listing.mockRestore();
        expect((await EnvironmentModel.findById(staging.id))?.name).toBe(
          "Staging",
        );
      },
    );

    test("a create is refused when the Default environment took the name after the first check", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization();
      const beforeRename = await OrganizationModel.getById(org.id);
      await OrganizationModel.patch(org.id, { defaultEnvironmentName: "Edge" });
      // The first check reads the organization as it was before the rename.
      const reading = vi
        .spyOn(OrganizationModel, "getById")
        .mockResolvedValueOnce(beforeRename);

      await expect(
        createEnvironment({ organizationId: org.id, data: { name: "edge" } }),
      ).rejects.toMatchObject(taken);
      reading.mockRestore();
      expect(await EnvironmentModel.listNames(org.id)).toHaveLength(0);
    });

    test("a save that sends no name does not wait for the organization's row", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization();
      const env = await createEnvironment({
        organizationId: org.id,
        data: { name: "Prod" },
      });
      const lock = vi.spyOn(OrganizationModel, "lockRowForUpdate");

      await updateEnvironment({
        id: env.id,
        organizationId: org.id,
        data: { description: "Edited" },
      });

      expect(lock).not.toHaveBeenCalled();
      lock.mockRestore();
    });
  });

  test("listEnvironments reports the default (no-environment) assigned count, excluding built-ins and env-assigned items", async ({
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const createItem = (
      name: string,
      environmentId: string | null,
      serverType: "remote" | "builtin" = "remote",
    ) =>
      InternalMcpCatalogModel.create(
        {
          name,
          serverType,
          serverUrl: "https://api.example.com/mcp/",
          scope: "org",
          environmentId,
        },
        { organizationId: org.id, authorId: user.id },
      );

    await createItem("no-env-1", null);
    await createItem("no-env-2", null);
    await createItem("builtin-no-env", null, "builtin"); // excluded
    const env = await createEnvironment({
      organizationId: org.id,
      data: { name: "Prod" },
    });
    await createItem("in-env", env.id); // excluded — assigned to an environment

    const listed = await listEnvironments({
      organizationId: org.id,
      userId: LISTER_ID,
    });
    expect(listed.defaultAssignedCatalogCount).toBe(2);
  });

  test("updateEnvironment throws 404 for unknown id", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    await expect(
      updateEnvironment({
        id: MISSING_ID,
        organizationId: org.id,
        data: { namespace: "x" },
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  test("deleteEnvironment throws 404 for unknown id", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    await expect(
      deleteEnvironment({ id: MISSING_ID, organizationId: org.id }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  test("deleteEnvironment rejects with 409 when catalog items are still assigned", async ({
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const env = await createEnvironment({
      organizationId: org.id,
      data: { name: "Prod" },
    });
    await InternalMcpCatalogModel.create(
      {
        name: "assigned-item",
        serverType: "remote",
        serverUrl: "https://api.example.com/mcp/",
        scope: "org",
        environmentId: env.id,
      },
      { organizationId: org.id, authorId: user.id },
    );

    await expect(
      deleteEnvironment({ id: env.id, organizationId: org.id }),
    ).rejects.toMatchObject({ statusCode: 409 });

    // Still present after the blocked delete.
    const listed = await listEnvironments({
      organizationId: org.id,
      userId: LISTER_ID,
    });
    expect(listed.environments.some((e) => e.id === env.id)).toBe(true);
  });

  test("deleteEnvironment succeeds when no catalog items are assigned", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const env = await createEnvironment({
      organizationId: org.id,
      data: { name: "Sandbox" },
    });
    await expect(
      deleteEnvironment({ id: env.id, organizationId: org.id }),
    ).resolves.toBeUndefined();
    const listed = await listEnvironments({
      organizationId: org.id,
      userId: LISTER_ID,
    });
    expect(listed.environments.some((e) => e.id === env.id)).toBe(false);
  });

  test("deleteEnvironment removes its managed Playwright runtime without treating it as an assignment", async ({
    makeInternalMcpCatalog,
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const env = await EnvironmentModel.create({
      organizationId: org.id,
      name: "Browser environment",
    });
    await makeInternalMcpCatalog({
      id: PLAYWRIGHT_MCP_CATALOG_ID,
      organizationId: null,
      name: "microsoft__playwright-mcp",
      serverType: "local",
      localConfig: {
        command: "node",
        transportType: "streamable-http",
        httpPort: 8080,
      },
    });
    await PlaywrightRuntimeModel.reconcileAll();
    expect(
      await PlaywrightRuntimeModel.findForEnvironment(env.id),
    ).not.toBeNull();

    await expect(
      deleteEnvironment({ id: env.id, organizationId: org.id }),
    ).resolves.toBeUndefined();

    expect(await PlaywrightRuntimeModel.findForEnvironment(env.id)).toBeNull();
    expect(await EnvironmentModel.findById(env.id)).toBeNull();
  });

  test("deleteEnvironment tears down the environment's engine on success, not on a rejected delete", async ({
    makeOrganization,
  }) => {
    const teardown = vi
      .spyOn(daggerEnvironmentRuntimeManager, "teardownEnvironmentEngine")
      .mockResolvedValue();
    try {
      const org = await makeOrganization();
      const env = await createEnvironment({
        organizationId: org.id,
        data: { name: "Sandbox" },
      });

      await deleteEnvironment({ id: env.id, organizationId: org.id });
      expect(teardown).toHaveBeenCalledWith(
        expect.objectContaining({ id: env.id }),
      );

      // A rejected delete must not tear down anything.
      teardown.mockClear();
      await expect(
        deleteEnvironment({ id: MISSING_ID, organizationId: org.id }),
      ).rejects.toThrow();
      expect(teardown).not.toHaveBeenCalled();
    } finally {
      teardown.mockRestore();
    }
  });

  test("a new environment is open to every member, and restricting it keeps its creator", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const creator = await makeUser();
    await makeMember(creator.id, org.id, { role: "admin" });
    const member = await makeUser();
    await makeMember(member.id, org.id);
    const open = await createEnvironment({
      organizationId: org.id,
      userId: creator.id,
      data: { name: "Sandbox" },
    });
    const locked = await createRestrictedEnvironment({
      organizationId: org.id,
      userId: creator.id,
      data: { name: "Prod" },
    });

    const listed = await listEnvironments({
      organizationId: org.id,
      userId: member.id,
    });
    const canDeploy = (id: string) =>
      listed.environments.find((e) => e.id === id)?.canDeploy;
    expect(canDeploy(open.id)).toBe(true);
    expect(canDeploy(locked.id)).toBe(false);
    const policy = await ResourcePermissionPolicyModel.find({
      organizationId: org.id,
      resource: "environment",
      scope: locked.id,
    });
    expect(policy?.grants).toEqual([
      expect.objectContaining({ subject: { type: "user", id: creator.id } }),
    ]);
  });

  /**
   * Deploying into a restricted environment is now `use` on that environment,
   * so these ask the question of two real members: one whose role carries the
   * grant and one whose role does not. The pair is what the retired
   * `deploy-to-restricted` action used to decide.
   */
  test("assertCanAssignEnvironment allows the default (null) environment to any member", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const member = await makeUser();
    await makeMember(member.id, org.id);
    await expect(
      assertCanAssignEnvironment({
        environmentId: null,
        organizationId: org.id,
        userId: member.id,
        resource: "mcpRegistry",
      }),
    ).resolves.toBeUndefined();
  });

  test("assertCanAssignEnvironment allows an unrestricted environment without any grant", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const env = await createEnvironment({
      organizationId: org.id,
      data: { name: "Sandbox" },
    });
    const member = await makeUser();
    await makeMember(member.id, org.id);
    await expect(
      assertCanAssignEnvironment({
        environmentId: env.id,
        organizationId: org.id,
        userId: member.id,
        resource: "mcpRegistry",
      }),
    ).resolves.toBeUndefined();
  });

  test("assertCanAssignEnvironment rejects a restricted environment without a grant on it (403)", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const env = await createRestrictedEnvironment({
      organizationId: org.id,
      data: { name: "Prod" },
    });
    const member = await makeUser();
    await makeMember(member.id, org.id);
    await expect(
      assertCanAssignEnvironment({
        environmentId: env.id,
        organizationId: org.id,
        userId: member.id,
        resource: "mcpRegistry",
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  test("assertCanAssignEnvironment allows a restricted environment with a wildcard grant", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const env = await createRestrictedEnvironment({
      organizationId: org.id,
      data: { name: "Prod" },
    });
    const admin = await makeUser();
    await makeMember(admin.id, org.id, { role: "admin" });
    await expect(
      assertCanAssignEnvironment({
        environmentId: env.id,
        organizationId: org.id,
        userId: admin.id,
        resource: "mcpRegistry",
      }),
    ).resolves.toBeUndefined();
  });

  /**
   * Every custom role holds `environment:read`. Deploying is `use`, and only
   * a stored grant confers it, so reading environments must never be taken
   * as licence to deploy into a restricted one.
   */
  test("a custom role holding only environment:read cannot use a restricted environment", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    const org = await makeOrganization();
    const env = await createRestrictedEnvironment({
      organizationId: org.id,
      data: { name: "Prod" },
    });
    const role = await makeCustomRole(org.id, {
      permission: { environment: ["read"] },
    });
    const member = await makeUser();
    await makeMember(member.id, org.id, { role: role.role });
    await expect(
      assertCanAssignEnvironment({
        environmentId: env.id,
        organizationId: org.id,
        userId: member.id,
        resource: "mcpRegistry",
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  /**
   * The axis the retired action could not express: authority over ONE
   * restricted environment, and not over its neighbour.
   */
  test("a grant on one restricted environment does not unlock another", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const granted = await createRestrictedEnvironment({
      organizationId: org.id,
      data: { name: "Prod EU" },
    });
    const other = await createRestrictedEnvironment({
      organizationId: org.id,
      data: { name: "Prod US" },
    });
    const member = await makeUser();
    await makeMember(member.id, org.id);
    await grantEnvironmentUse({
      organizationId: org.id,
      environmentId: granted.id,
      userId: member.id,
    });
    await expect(
      assertCanAssignEnvironment({
        environmentId: granted.id,
        organizationId: org.id,
        userId: member.id,
        resource: "mcpRegistry",
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertCanAssignEnvironment({
        environmentId: other.id,
        organizationId: org.id,
        userId: member.id,
        resource: "mcpRegistry",
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  test("a grant limited to some kinds deploys those kinds into the environment and no others", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const launch = await createRestrictedEnvironment({
      organizationId: org.id,
      data: { name: "Launch" },
    });
    const other = await createRestrictedEnvironment({
      organizationId: org.id,
      data: { name: "Other" },
    });
    const member = await makeUser();
    await makeMember(member.id, org.id);
    await grantEnvironmentDeployKinds({
      organizationId: org.id,
      environmentId: launch.id,
      userId: member.id,
      kinds: ["agent", "app"],
    });

    const deployable = async (environmentId: string) => {
      const kinds: EnvironmentDeployKind[] = [];
      for (const resource of ENVIRONMENT_DEPLOY_KINDS) {
        const allowed = await assertCanAssignEnvironment({
          environmentId,
          organizationId: org.id,
          userId: member.id,
          resource,
        }).then(
          () => true,
          (error) => {
            expect(error).toMatchObject({ statusCode: 403 });
            return false;
          },
        );
        if (allowed) kinds.push(resource);
      }
      return kinds;
    };
    expect(await deployable(launch.id)).toEqual(["agent", "app"]);
    // The limit names one environment: it opens nothing elsewhere.
    expect(await deployable(other.id)).toEqual([]);

    // Widening the same person to `use` deploys every kind there.
    await grantEnvironmentUse({
      organizationId: org.id,
      environmentId: launch.id,
      userId: member.id,
    });
    expect(await deployable(launch.id)).toEqual(ENVIRONMENT_DEPLOY_KINDS);
  });

  test("the environment list reports the kinds the caller may deploy into each environment", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const open = await createEnvironment({
      organizationId: org.id,
      data: { name: "Sandbox" },
    });
    const limited = await createRestrictedEnvironment({
      organizationId: org.id,
      data: { name: "Launch" },
    });
    const closed = await createRestrictedEnvironment({
      organizationId: org.id,
      data: { name: "Prod" },
    });
    const member = await makeUser();
    await makeMember(member.id, org.id);
    await grantEnvironmentDeployKinds({
      organizationId: org.id,
      environmentId: limited.id,
      userId: member.id,
      kinds: ["agent"],
    });

    const { environments } = await listEnvironments({
      organizationId: org.id,
      userId: member.id,
    });
    const byId = new Map(
      environments.map((environment) => [environment.id, environment]),
    );
    expect(byId.get(open.id)).toMatchObject({
      canDeploy: true,
      deployKinds: ENVIRONMENT_DEPLOY_KINDS,
    });
    expect(byId.get(limited.id)).toMatchObject({
      canDeploy: false,
      deployKinds: ["agent"],
    });
    expect(byId.get(closed.id)).toMatchObject({
      canDeploy: false,
      deployKinds: [],
    });
  });

  test("a new resource falls back to the Default environment when its landing environment is closed to that kind", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const launch = await createRestrictedEnvironment({
      organizationId: org.id,
      data: { name: "Launch" },
    });
    await updateEnvironmentResourceDefaults({
      organizationId: org.id,
      data: { agent: launch.id, mcpRegistry: launch.id },
    });
    const member = await makeUser();
    await makeMember(member.id, org.id);
    await grantEnvironmentDeployKinds({
      organizationId: org.id,
      environmentId: launch.id,
      userId: member.id,
      kinds: ["agent"],
    });

    expect(
      await resolveDefaultEnvironmentForNewResource({
        organizationId: org.id,
        userId: member.id,
        resource: "agent",
      }),
    ).toBe(launch.id);
    expect(
      await resolveDefaultEnvironmentForNewResource({
        organizationId: org.id,
        userId: member.id,
        resource: "mcpRegistry",
      }),
    ).toBeNull();
  });

  test("assertCanAssignEnvironment throws 404 for an unknown environment", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const admin = await makeUser();
    await makeMember(admin.id, org.id, { role: "admin" });
    await expect(
      assertCanAssignEnvironment({
        environmentId: MISSING_ID,
        organizationId: org.id,
        userId: admin.id,
        resource: "mcpRegistry",
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});

const BLOCK_PROD = "^(?!.*(prod|production)).*$";

describe("Environment validation regex", () => {
  test("assertValuesMatchEnvironmentRegex names the environment in the rejection", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const env = await createEnvironment({
      organizationId: org.id,
      data: { name: "staging", validationRegex: BLOCK_PROD },
    });
    await expect(
      assertValuesMatchEnvironmentRegex({
        environmentId: env.id,
        organizationId: org.id,
        valueSets: [{ host: "prod-host" }],
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('"staging"'),
    });
  });

  test("assertValuesMatchEnvironmentRegex allows values that match the rule", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const env = await createEnvironment({
      organizationId: org.id,
      data: { name: "staging", validationRegex: BLOCK_PROD },
    });
    await expect(
      assertValuesMatchEnvironmentRegex({
        environmentId: env.id,
        organizationId: org.id,
        valueSets: [{ host: "staging-host" }, { region: "eu" }],
      }),
    ).resolves.toBeUndefined();
  });

  test("assertValuesMatchEnvironmentRegex rejects a forbidden value across any value set with 400", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const env = await createEnvironment({
      organizationId: org.id,
      data: { name: "staging", validationRegex: BLOCK_PROD },
    });
    await expect(
      assertValuesMatchEnvironmentRegex({
        environmentId: env.id,
        organizationId: org.id,
        valueSets: [{ host: "ok-host" }, { DB: "my-prod-db" }],
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  test("assertValuesMatchEnvironmentRegex is a no-op when the environment has no rule", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const env = await createEnvironment({
      organizationId: org.id,
      data: { name: "open" },
    });
    await expect(
      assertValuesMatchEnvironmentRegex({
        environmentId: env.id,
        organizationId: org.id,
        valueSets: [{ host: "anything-prod" }],
      }),
    ).resolves.toBeUndefined();
  });

  test("assertValuesMatchEnvironmentRegex enforces the org default rule for a null environment", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    await OrganizationModel.patch(org.id, {
      defaultEnvironmentValidationRegex: BLOCK_PROD,
    });
    await expect(
      assertValuesMatchEnvironmentRegex({
        environmentId: null,
        organizationId: org.id,
        valueSets: [{ host: "prod-host" }],
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});
