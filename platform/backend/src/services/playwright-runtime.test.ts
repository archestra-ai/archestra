import { PLAYWRIGHT_MCP_CATALOG_ID } from "@archestra/shared";
import { vi } from "vitest";
import {
  McpServerModel,
  OrganizationModel,
  PlaywrightRuntimeModel,
} from "@/models";
import { beforeEach, describe, expect, mustExist, test } from "@/test";
import {
  initializeManagedPlaywrightRuntime,
  reconcileManagedPlaywrightSetting,
} from "./playwright-runtime";

const {
  getOrLoadDeployment,
  reloadToolsForServer,
  waitForDeploymentReady,
  removeMcpServer,
  startServer,
  runtime,
} = vi.hoisted(() => ({
  getOrLoadDeployment: vi.fn(),
  removeMcpServer: vi.fn(),
  startServer: vi.fn(),
  reloadToolsForServer: vi.fn(),
  waitForDeploymentReady: vi.fn(),
  // What the runtime manager reports: whether the runtime is running, and
  // whether the deployment has a cluster at all.
  runtime: { isEnabled: true, hasNoCluster: false },
}));

vi.mock("@/k8s/mcp-server-runtime/manager", () => ({
  default: {
    getOrLoadDeployment,
    removeMcpServer,
    startServer,
    get isEnabled() {
      return runtime.isEnabled;
    },
    get hasNoCluster() {
      return runtime.hasNoCluster;
    },
  },
}));

beforeEach(() => {
  runtime.isEnabled = true;
  runtime.hasNoCluster = false;
  // Every test starts from a cluster that answers. The suite shuffles tests,
  // so a failure one test arranges must not stay armed for the next.
  removeMcpServer.mockReset().mockResolvedValue(undefined);
  startServer.mockReset().mockResolvedValue(undefined);
});

vi.mock("@/services/mcp-reinstall", () => ({ reloadToolsForServer }));

describe("initializeManagedPlaywrightRuntime", () => {
  beforeEach(() => {
    removeMcpServer.mockResolvedValue(undefined);
    startServer.mockResolvedValue(undefined);
    getOrLoadDeployment.mockResolvedValue({ waitForDeploymentReady });
    waitForDeploymentReady.mockResolvedValue(undefined);
    reloadToolsForServer.mockResolvedValue({
      created: 1,
      updated: 0,
      unchanged: 0,
      deleted: 0,
    });
  });

  test("waits for the Default runtime, discovers tools, and records success", async ({
    makeInternalMcpCatalog,
  }) => {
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
    const server = mustExist(
      await PlaywrightRuntimeModel.findForEnvironment(null),
    );

    await initializeManagedPlaywrightRuntime();

    expect(getOrLoadDeployment).toHaveBeenCalledWith(server.id);
    expect(waitForDeploymentReady).toHaveBeenCalledWith(60, 2000);
    expect(reloadToolsForServer).toHaveBeenCalledWith(server);
    expect(await McpServerModel.findById(server.id)).toMatchObject({
      localInstallationStatus: "success",
      localInstallationError: null,
    });
  });

  for (const failureStage of ["readiness", "discovery"]) {
    test(`preserves legacy installs after ${failureStage} failure and retires them after a successful retry`, async ({
      makeInternalMcpCatalog,
    }) => {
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
      const server = mustExist(
        await PlaywrightRuntimeModel.findForEnvironment(null),
      );
      const legacy = await McpServerModel.create({
        name: "legacy-browser",
        catalogId: PLAYWRIGHT_MCP_CATALOG_ID,
        serverType: "local",
        scope: "org",
      });
      const failingBoundary =
        failureStage === "readiness"
          ? waitForDeploymentReady
          : reloadToolsForServer;
      failingBoundary.mockRejectedValueOnce(
        new Error(`${failureStage} failed`),
      );

      await expect(
        initializeManagedPlaywrightRuntime(),
      ).resolves.toBeUndefined();

      expect(await McpServerModel.findById(server.id)).toMatchObject({
        localInstallationStatus: "error",
        localInstallationError: `${failureStage} failed`,
      });
      expect(await McpServerModel.findById(legacy.id)).not.toBeNull();

      await initializeManagedPlaywrightRuntime();

      expect(await McpServerModel.findById(legacy.id)).toBeNull();
      expect(await McpServerModel.findById(server.id)).toMatchObject({
        localInstallationStatus: "success",
        localInstallationError: null,
      });
    });
  }
});

test("disable tears down Default and environment runtimes, retains failures for retry, and prevents startup revival", async ({
  makeOrganization,
  makeInternalMcpCatalog,
}) => {
  const organization = await makeOrganization();
  await makeInternalMcpCatalog({
    id: PLAYWRIGHT_MCP_CATALOG_ID,
    organizationId: null,
    name: "microsoft__playwright-mcp",
    serverType: "local",
  });
  const { default: EnvironmentModel } = await import("@/models/environment");
  await EnvironmentModel.create({
    organizationId: organization.id,
    name: "Extra",
    namespace: "extra",
  });
  const servers = await PlaywrightRuntimeModel.reconcileAll();
  removeMcpServer.mockResolvedValue(undefined);
  removeMcpServer.mockRejectedValueOnce(new Error("Kubernetes unavailable"));
  await expect(
    reconcileManagedPlaywrightSetting({
      organizationId: organization.id,
      settings: { playwrightMcpEnabled: false },
    }),
  ).rejects.toThrow("cleanup is incomplete");
  expect(
    (await OrganizationModel.getById(organization.id))?.playwrightMcpEnabled,
  ).toBe(false);
  expect(await PlaywrightRuntimeModel.findAllInstallations()).toHaveLength(1);
  expect(await PlaywrightRuntimeModel.reconcileAll()).toEqual([]);
  expect(removeMcpServer).toHaveBeenCalledWith(servers[0].id, {
    strictCleanup: true,
    requirePlaywrightDisabled: true,
  });
  await initializeManagedPlaywrightRuntime();
  expect(await PlaywrightRuntimeModel.findAllInstallations()).toEqual([]);
  for (const server of servers)
    expect(await McpServerModel.findById(server.id)).toBeNull();
  await reconcileManagedPlaywrightSetting({
    organizationId: organization.id,
    settings: { playwrightMcpEnabled: true },
  });
  expect(
    (await PlaywrightRuntimeModel.reconcileAll()).map((s) => s.id).sort(),
  ).toEqual(servers.map((s) => s.id).sort());
  expect(startServer).toHaveBeenCalled();
});

test("without Kubernetes the setting is stored in both directions and nothing is started, stopped or reported as failed", async ({
  makeOrganization,
  makeInternalMcpCatalog,
}) => {
  const organization = await makeOrganization();
  await makeInternalMcpCatalog({
    id: PLAYWRIGHT_MCP_CATALOG_ID,
    organizationId: null,
    name: "microsoft__playwright-mcp",
    serverType: "local",
  });
  const servers = await PlaywrightRuntimeModel.reconcileAll();
  expect(servers).toHaveLength(1);
  runtime.isEnabled = false;
  runtime.hasNoCluster = true;
  // What a cluster call answers on a deployment without Kubernetes.
  removeMcpServer.mockRejectedValue(
    new Error(
      "Cannot verify browser runtime teardown: Kubernetes deployment is unavailable",
    ),
  );
  startServer.mockRejectedValue(
    new Error("Kubernetes API client not initialized"),
  );

  await expect(
    reconcileManagedPlaywrightSetting({
      organizationId: organization.id,
      settings: { playwrightMcpEnabled: false },
    }),
  ).resolves.toMatchObject({ playwrightMcpEnabled: false });
  expect(await PlaywrightRuntimeModel.isEnabled()).toBe(false);
  // The installs wait for a process that can verify their teardown.
  expect(await PlaywrightRuntimeModel.findAllInstallations()).toHaveLength(1);

  await expect(
    reconcileManagedPlaywrightSetting({
      organizationId: organization.id,
      settings: { playwrightMcpEnabled: true },
    }),
  ).resolves.toMatchObject({ playwrightMcpEnabled: true });
  expect(await PlaywrightRuntimeModel.isEnabled()).toBe(true);
  expect(removeMcpServer).not.toHaveBeenCalled();
  expect(startServer).not.toHaveBeenCalled();
});

test("a runtime that is not running on a deployment with Kubernetes still attempts the teardown, and reports one it could not finish", async ({
  makeOrganization,
  makeInternalMcpCatalog,
}) => {
  const organization = await makeOrganization();
  await makeInternalMcpCatalog({
    id: PLAYWRIGHT_MCP_CATALOG_ID,
    organizationId: null,
    name: "microsoft__playwright-mcp",
    serverType: "local",
  });
  const [server] = await PlaywrightRuntimeModel.reconcileAll();
  // The runtime failed to start or was shut down, but the cluster exists and
  // may still run the browser pods.
  runtime.isEnabled = false;
  removeMcpServer.mockRejectedValueOnce(new Error("Kubernetes unavailable"));

  await expect(
    reconcileManagedPlaywrightSetting({
      organizationId: organization.id,
      settings: { playwrightMcpEnabled: false },
    }),
  ).rejects.toThrow("cleanup is incomplete");
  expect(await PlaywrightRuntimeModel.isEnabled()).toBe(false);
  expect(await PlaywrightRuntimeModel.findAllInstallations()).toHaveLength(1);

  // Saving again finishes it once the cluster answers.
  await expect(
    reconcileManagedPlaywrightSetting({
      organizationId: organization.id,
      settings: { playwrightMcpEnabled: false },
    }),
  ).resolves.toMatchObject({ playwrightMcpEnabled: false });
  expect(removeMcpServer).toHaveBeenLastCalledWith(server.id, {
    strictCleanup: true,
    requirePlaywrightDisabled: true,
  });
  expect(await PlaywrightRuntimeModel.findAllInstallations()).toEqual([]);
});

test("a late cleanup cannot retire a runtime after browser policy is re-enabled", async ({
  makeOrganization,
  makeInternalMcpCatalog,
}) => {
  const organization = await makeOrganization();
  await makeInternalMcpCatalog({
    id: PLAYWRIGHT_MCP_CATALOG_ID,
    organizationId: null,
    name: "microsoft__playwright-mcp",
    serverType: "local",
  });
  const [server] = await PlaywrightRuntimeModel.reconcileAll();
  await OrganizationModel.patch(organization.id, {
    playwrightMcpEnabled: false,
  });
  removeMcpServer.mockImplementationOnce(async () => {
    await OrganizationModel.patch(organization.id, {
      playwrightMcpEnabled: true,
    });
  });
  expect(
    await McpServerModel.delete(server.id, {
      strictCleanup: true,
      requirePlaywrightDisabled: true,
    }),
  ).toBe(false);
  expect(await PlaywrightRuntimeModel.findForEnvironment(null)).toMatchObject({
    id: server.id,
  });
});

test("an enable waits for another replica's disable cleanup to finish", async ({
  makeOrganization,
  makeInternalMcpCatalog,
}) => {
  const organization = await makeOrganization();
  await makeInternalMcpCatalog({
    id: PLAYWRIGHT_MCP_CATALOG_ID,
    organizationId: null,
    name: "microsoft__playwright-mcp",
    serverType: "local",
  });
  const [server] = await PlaywrightRuntimeModel.reconcileAll();
  removeMcpServer.mockClear();
  let releaseCleanup = () => {};
  const pendingCleanup = new Promise<void>((resolve) => {
    releaseCleanup = resolve;
  });
  let signalCleanupStarted = () => {};
  const cleanupStarted = new Promise<void>((resolve) => {
    signalCleanupStarted = resolve;
  });
  removeMcpServer.mockImplementationOnce(() => {
    signalCleanupStarted();
    return pendingCleanup;
  });
  getOrLoadDeployment.mockResolvedValue({ waitForDeploymentReady });
  waitForDeploymentReady.mockResolvedValue(undefined);
  reloadToolsForServer.mockResolvedValue({
    created: 0,
    updated: 0,
    unchanged: 0,
    deleted: 0,
  });
  const disabling = reconcileManagedPlaywrightSetting({
    organizationId: organization.id,
    settings: { playwrightMcpEnabled: false },
  });
  let enabling:
    | ReturnType<typeof reconcileManagedPlaywrightSetting>
    | undefined;
  try {
    // Synchronize on cleanup itself, rather than a scheduling deadline.
    await Promise.race([cleanupStarted, disabling]);
    expect(removeMcpServer).toHaveBeenCalledWith(server.id, {
      strictCleanup: true,
      requirePlaywrightDisabled: true,
    });
    enabling = reconcileManagedPlaywrightSetting({
      organizationId: organization.id,
      settings: { playwrightMcpEnabled: true },
    });
    expect(await PlaywrightRuntimeModel.isEnabled()).toBe(false);
  } finally {
    releaseCleanup();
    await Promise.all([disabling, enabling]);
  }
  expect(await PlaywrightRuntimeModel.findForEnvironment(null)).toMatchObject({
    id: server.id,
  });
  expect(await PlaywrightRuntimeModel.isEnabled()).toBe(true);
});
