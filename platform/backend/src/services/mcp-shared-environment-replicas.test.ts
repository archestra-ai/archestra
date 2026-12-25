import { vi } from "vitest";
import {
  InternalMcpCatalogModel,
  InternalMcpCatalogSharedEnvironmentModel,
  McpServerModel,
  McpSharedEnvironmentReplicaModel,
} from "@/models";
import { createEnvironment } from "@/services/environments/environment";
import { beforeEach, describe, expect, mustExist, test } from "@/test";
import type { TestFixtures } from "@/test/fixtures";
import { drainBackgroundWork } from "@/utils/background-work";
import {
  reconcileSharedEnvironmentReplicas,
  resolveCallerReplicaId,
  SharedEnvironmentReplicaUnavailableError,
  withdrawSharesFromEnvironment,
} from "./mcp-shared-environment-replicas";

const { startServer, removeMcpServer } = vi.hoisted(() => ({
  startServer: vi.fn(),
  removeMcpServer: vi.fn(),
}));

// The Kubernetes runtime is the process boundary: the cluster itself.
vi.mock("@/k8s/mcp-server-runtime/manager", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/k8s/mcp-server-runtime/manager")>();
  return {
    ...original,
    default: { isEnabled: true, startServer, removeMcpServer },
  };
});

const localConfig = {
  command: "node",
  arguments: ["server.js"],
  transportType: "stdio" as const,
};

describe("shared environment replicas", () => {
  let organizationId: string;

  beforeEach(async ({ makeOrganization }) => {
    vi.clearAllMocks();
    startServer.mockResolvedValue(undefined);
    removeMcpServer.mockResolvedValue(undefined);
    organizationId = (await makeOrganization()).id;
  });

  /** Starts of these servers: other files' background work may start theirs. */
  const startsOf = (servers: { id: string }[]) =>
    startServer.mock.calls.filter(([started]) =>
      servers.some((server) => server.id === (started as { id: string }).id),
    ).length;

  const environment = (name: string) =>
    createEnvironment({ organizationId, data: { name } });

  async function sharedServer(params: {
    makeInternalMcpCatalog: TestFixtures["makeInternalMcpCatalog"];
    homeEnvironmentId: string | null;
    sharedEnvironmentIds: string[];
    multitenant?: boolean;
  }) {
    const catalog = await params.makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
      localConfig,
      environmentId: params.homeEnvironmentId,
      multitenant: params.multitenant ?? false,
    });
    await InternalMcpCatalogSharedEnvironmentModel.replace({
      catalogId: catalog.id,
      environmentIds: params.sharedEnvironmentIds,
    });
    return catalog;
  }

  test("runs one copy of each install in every shared environment, under that environment", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const home = await environment("Home");
    const support = await environment("Support");
    const finance = await environment("Finance");
    const catalog = await sharedServer({
      makeInternalMcpCatalog,
      homeEnvironmentId: home.id,
      sharedEnvironmentIds: [support.id, finance.id],
    });
    const install = await makeMcpServer({ catalogId: catalog.id });

    await reconcileSharedEnvironmentReplicas(catalog.id);

    const replicas = await McpSharedEnvironmentReplicaModel.findReplicasOf(
      install.id,
    );
    expect(replicas).toHaveLength(2);
    const variants = await McpSharedEnvironmentReplicaModel.findVariants(
      catalog.id,
    );
    expect(variants.map((variant) => variant.environmentId).sort()).toEqual(
      [support.id, finance.id].sort(),
    );
    for (const replica of replicas) {
      const variant = mustExist(
        await InternalMcpCatalogModel.findById(mustExist(replica.catalogId)),
      );
      expect(variants.map(({ id }) => id)).toContain(variant.id);
      expect(variant.localConfig).toEqual(catalog.localConfig);
      expect(replica.deploymentName).not.toBe(install.deploymentName);
    }
    expect(startsOf(replicas)).toBe(2);
    for (const replica of replicas) {
      expect(
        (await McpServerModel.findById(replica.id))?.localInstallationStatus,
      ).toBe("success");
    }

    // Idempotent: a second pass starts nothing new.
    await reconcileSharedEnvironmentReplicas(catalog.id);
    expect(startsOf(replicas)).toBe(2);
    expect(
      await McpSharedEnvironmentReplicaModel.findReplicasOf(install.id),
    ).toHaveLength(2);
  });

  test("keeps replicas out of the install list", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const support = await environment("Support");
    const catalog = await sharedServer({
      makeInternalMcpCatalog,
      homeEnvironmentId: null,
      sharedEnvironmentIds: [support.id],
    });
    const install = await makeMcpServer({ catalogId: catalog.id });
    await reconcileSharedEnvironmentReplicas(catalog.id);

    const listed = (await McpServerModel.findByCatalogId(catalog.id)).map(
      (server) => server.id,
    );
    const all = await McpServerModel.findAll();
    expect(all.some((server) => server.replicaOfId !== null)).toBe(false);
    expect(listed).toContain(install.id);
  });

  test("tears a copy down when its environment stops being shared", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const support = await environment("Support");
    const finance = await environment("Finance");
    const catalog = await sharedServer({
      makeInternalMcpCatalog,
      homeEnvironmentId: null,
      sharedEnvironmentIds: [support.id, finance.id],
    });
    const install = await makeMcpServer({ catalogId: catalog.id });
    await reconcileSharedEnvironmentReplicas(catalog.id);
    const financeReplicaId = McpSharedEnvironmentReplicaModel.replicaId({
      mcpServerId: install.id,
      environmentId: finance.id,
    });

    await InternalMcpCatalogSharedEnvironmentModel.replace({
      catalogId: catalog.id,
      environmentIds: [support.id],
    });
    await reconcileSharedEnvironmentReplicas(catalog.id);

    expect(removeMcpServer).toHaveBeenCalledWith(financeReplicaId);
    const remaining = await McpSharedEnvironmentReplicaModel.findReplicasOf(
      install.id,
    );
    expect(remaining.map((replica) => replica.id)).toEqual([
      McpSharedEnvironmentReplicaModel.replicaId({
        mcpServerId: install.id,
        environmentId: support.id,
      }),
    ]);
    expect(
      (await McpSharedEnvironmentReplicaModel.findVariants(catalog.id)).map(
        (variant) => variant.environmentId,
      ),
    ).toEqual([support.id]);
  });

  test("uninstalling an install removes its copies", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const support = await environment("Support");
    const catalog = await sharedServer({
      makeInternalMcpCatalog,
      homeEnvironmentId: null,
      sharedEnvironmentIds: [support.id],
    });
    const install = await makeMcpServer({ catalogId: catalog.id });
    await reconcileSharedEnvironmentReplicas(catalog.id);
    const [replica] = await McpSharedEnvironmentReplicaModel.findReplicasOf(
      install.id,
    );

    await McpServerModel.delete(install.id);

    expect(removeMcpServer).toHaveBeenCalledWith(mustExist(replica).id);
    expect(
      await McpSharedEnvironmentReplicaModel.findReplicasOf(install.id),
    ).toEqual([]);
  });

  test("deleting an environment withdraws its shares and copies", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const support = await environment("Support");
    const catalog = await sharedServer({
      makeInternalMcpCatalog,
      homeEnvironmentId: null,
      sharedEnvironmentIds: [support.id],
    });
    const install = await makeMcpServer({ catalogId: catalog.id });
    await reconcileSharedEnvironmentReplicas(catalog.id);

    await withdrawSharesFromEnvironment(support.id);

    expect(
      await InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIds(
        catalog.id,
      ),
    ).toEqual([]);
    expect(
      await McpSharedEnvironmentReplicaModel.findReplicasOf(install.id),
    ).toEqual([]);
    expect(
      await McpSharedEnvironmentReplicaModel.findVariants(catalog.id),
    ).toEqual([]);
  });

  test("an install edit reaches its copies", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const support = await environment("Support");
    const catalog = await sharedServer({
      makeInternalMcpCatalog,
      homeEnvironmentId: null,
      sharedEnvironmentIds: [support.id],
    });
    const install = await makeMcpServer({ catalogId: catalog.id });
    await reconcileSharedEnvironmentReplicas(catalog.id);

    await McpServerModel.update(install.id, {
      environmentValues: { GREETING: "v2" },
    });

    const [replica] = await McpSharedEnvironmentReplicaModel.findReplicasOf(
      install.id,
    );
    expect(mustExist(replica).environmentValues).toEqual({ GREETING: "v2" });
  });

  test("does not start copies of an install that awaits a reinstall", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const support = await environment("Support");
    const catalog = await sharedServer({
      makeInternalMcpCatalog,
      homeEnvironmentId: null,
      sharedEnvironmentIds: [support.id],
    });
    const install = await makeMcpServer({ catalogId: catalog.id });
    await McpServerModel.update(install.id, { reinstallRequired: true });

    await reconcileSharedEnvironmentReplicas(catalog.id);

    const replicas = await McpSharedEnvironmentReplicaModel.findReplicasOf(
      install.id,
    );
    expect(replicas).toHaveLength(1);
    expect(startsOf(replicas)).toBe(0);
  });

  test("gives each shared environment its own deployment of a multitenant server", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const support = await environment("Support");
    const catalog = await sharedServer({
      makeInternalMcpCatalog,
      homeEnvironmentId: null,
      sharedEnvironmentIds: [support.id],
      multitenant: true,
    });
    await makeMcpServer({ catalogId: catalog.id });

    await reconcileSharedEnvironmentReplicas(catalog.id);

    const [variantRow] = await McpSharedEnvironmentReplicaModel.findVariants(
      catalog.id,
    );
    const variant = mustExist(
      await InternalMcpCatalogModel.findById(mustExist(variantRow).id),
    );
    expect(variant.multitenant).toBe(true);
    expect(variant.deploymentName).toBeTruthy();
    expect(variant.deploymentName).not.toBe(catalog.deploymentName);
  });

  describe("resolveCallerReplicaId", () => {
    test("routes a caller in a shared environment to that environment's copy", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
    }) => {
      const home = await environment("Home");
      const support = await environment("Support");
      const catalog = await sharedServer({
        makeInternalMcpCatalog,
        homeEnvironmentId: home.id,
        sharedEnvironmentIds: [support.id],
      });
      const install = await makeMcpServer({ catalogId: catalog.id });
      await reconcileSharedEnvironmentReplicas(catalog.id);
      const catalogItem = {
        ...catalog,
        sharedEnvironmentIds: [support.id],
      };

      expect(
        await resolveCallerReplicaId({
          catalogItem,
          mcpServerId: install.id,
          callerEnvironmentId: support.id,
        }),
      ).toBe(
        McpSharedEnvironmentReplicaModel.replicaId({
          mcpServerId: install.id,
          environmentId: support.id,
        }),
      );
      // The home environment, and environments the server is not shared
      // with, keep the install itself.
      expect(
        await resolveCallerReplicaId({
          catalogItem,
          mcpServerId: install.id,
          callerEnvironmentId: home.id,
        }),
      ).toBeNull();
      expect(
        await resolveCallerReplicaId({
          catalogItem,
          mcpServerId: install.id,
          callerEnvironmentId: null,
        }),
      ).toBeNull();
    });

    test("refuses, rather than falling back to the home copy, while the copy does not exist", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
    }) => {
      const support = await environment("Support");
      const catalog = await sharedServer({
        makeInternalMcpCatalog,
        homeEnvironmentId: null,
        sharedEnvironmentIds: [support.id],
      });
      const install = await makeMcpServer({ catalogId: catalog.id });

      await expect(
        resolveCallerReplicaId({
          catalogItem: { ...catalog, sharedEnvironmentIds: [support.id] },
          mcpServerId: install.id,
          callerEnvironmentId: support.id,
        }),
      ).rejects.toBeInstanceOf(SharedEnvironmentReplicaUnavailableError);

      // The refusal starts a reconcile, so a retry finds the copy. Waiting for
      // it also keeps its start out of whichever test runs next.
      await drainBackgroundWork();
      expect(
        await McpSharedEnvironmentReplicaModel.findReplicasOf(install.id),
      ).toHaveLength(1);
    });
  });
});
