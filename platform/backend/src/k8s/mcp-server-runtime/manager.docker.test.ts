import { randomUUID } from "node:crypto";
import * as k8s from "@kubernetes/client-node";
import { vi } from "vitest";
import config from "@/config";
import { DOCKER_LABELS } from "@/docker/container-spec";
import {
  InternalMcpCatalogModel,
  McpDeploymentLeaseModel,
  McpServerModel,
} from "@/models";
import { beforeEach, describe, expect, test } from "@/test";
import type { InternalMcpCatalog, McpServer } from "@/types";
import { MCP_DEPLOYMENT_TRANSITION_LEASE_SCOPE } from "./deployment-transition";
import { McpServerRuntimeManager } from "./manager";

/**
 * The engine, reduced to what a manager test looks at. Its behaviour is
 * checked against real Docker in docker-backend.engine.test.ts.
 */
const engine = vi.hoisted(() => ({
  containers: new Map<
    string,
    { image: string; labels: Record<string, string>; startedAt: string }
  >(),
  images: new Set<string>(),
  pull: (_image: string): Promise<void> => Promise.resolve(),
}));

vi.mock("@/docker/docker-client", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/docker/docker-client")>();
  const network = {
    Id: "network",
    Labels: {} as Record<string, string>,
    Internal: false,
  };
  class FakeDockerClient {
    address = "unix:///fake.sock";
    isLocal = true;
    version = async () => ({ Version: "29.0.0", ApiVersion: "1.52" });
    listNetworks = async (labels: string[]) => {
      network.Labels = Object.fromEntries(labels.map((l) => l.split("=")));
      return labels.some((l) => l.endsWith("=open")) ? [network] : [];
    };
    inspectNetwork = async () => network;
    inspectImage = async (image: string) =>
      engine.images.has(image) ? { Id: image, RepoDigests: [] } : undefined;
    pullImage = async ({ reference }: { reference: string }) => {
      await engine.pull(reference);
      engine.images.add(reference);
    };
    createContainer = async (
      _name: string,
      body: { Image: string; Labels: Record<string, string> },
    ) => {
      const Id = randomUUID();
      engine.containers.set(Id, {
        image: body.Image,
        labels: body.Labels,
        startedAt: "0001-01-01T00:00:00Z",
      });
      return { Id };
    };
    startContainer = async (id: string) => {
      const container = engine.containers.get(id);
      if (container) container.startedAt = new Date(0).toISOString();
    };
    stopContainer = async () => {};
    removeContainer = async (id: string) => {
      engine.containers.delete(id);
    };
    listContainers = async (labels: string[]) =>
      [...engine.containers]
        .filter(([, container]) =>
          labels.every((label) => {
            const [key, value] = label.split("=");
            return container.labels[key] === value;
          }),
        )
        .map(([Id, { labels: Labels }]) => ({ Id, Labels, Created: 0 }));
    inspectContainer = async (id: string) => {
      const container = engine.containers.get(id);
      return (
        container && {
          Id: id,
          Name: `/${id}`,
          Created: new Date(0).toISOString(),
          Image: container.image,
          RestartCount: 0,
          State: {
            Status: "running",
            Running: true,
            StartedAt: container.startedAt,
          },
          Config: { Image: container.image, Labels: container.labels },
          HostConfig: { NetworkMode: "network", PortBindings: null },
          NetworkSettings: { Networks: { open: { NetworkID: "network" } } },
        }
      );
    };
  }
  return { ...original, DockerClient: FakeDockerClient };
});

const IMAGE = "ghcr.io/example/server:1";

describe("McpServerRuntimeManager with the Docker backend", () => {
  let manager: McpServerRuntimeManager;
  let catalogItem: InternalMcpCatalog;
  let server: McpServer;

  beforeEach(
    async ({ makeOrganization, makeInternalMcpCatalog, makeMcpServer }) => {
      config.orchestrator.dockerEnabled = true;
      engine.containers.clear();
      engine.images.clear();
      engine.pull = async () => {};
      const { id: organizationId } = await makeOrganization();
      catalogItem = (await makeInternalMcpCatalog({
        organizationId,
        serverType: "local",
        localConfig: { dockerImage: IMAGE },
      })) as InternalMcpCatalog;
      server = (await makeMcpServer({
        catalogId: catalogItem.id,
      })) as McpServer;
      manager = new McpServerRuntimeManager();
      return () => {
        config.orchestrator.dockerEnabled = false;
        vi.restoreAllMocks();
      };
    },
  );

  test("never loads a kubeconfig", async () => {
    const load = vi.spyOn(k8s.KubeConfig.prototype, "loadFromFile");
    const loadDefault = vi.spyOn(k8s.KubeConfig.prototype, "loadFromDefault");
    const loadCluster = vi.spyOn(k8s.KubeConfig.prototype, "loadFromCluster");

    await new McpServerRuntimeManager().startServer(server);

    expect(load).not.toHaveBeenCalled();
    expect(loadDefault).not.toHaveBeenCalled();
    expect(loadCluster).not.toHaveBeenCalled();
  });

  test("an install returns while the image downloads, and the server starts after it", async () => {
    const download = holdPull();

    await manager.startServer(server);
    expect(engine.containers.size).toBe(0);
    expect(manager.statusSummary.mcpServers[server.id]).toMatchObject({
      state: "pending",
      message: "Pulling the image",
    });

    download.finish();
    await vi.waitFor(() => expect(engine.containers.size).toBe(1));
    const workload = await manager.getOrLoadDeployment(server.id);
    await workload?.waitForDeploymentReady(3, 10);
  });

  test("a server uninstalled during the download never starts", async () => {
    const download = holdPull();
    await manager.startServer(server);

    await manager.removeMcpServer(server.id);
    await McpServerModel.delete(server.id);
    download.finish();

    await settle();
    expect(engine.containers.size).toBe(0);
  });

  test("a server uninstalled while its start waits for its turn never starts", async () => {
    const download = holdPull();
    await manager.startServer(server);

    await McpDeploymentLeaseModel.withLeaseWhenAvailable(
      {
        scope: MCP_DEPLOYMENT_TRANSITION_LEASE_SCOPE,
        key: `docker/${server.id}`,
        timeoutMs: 1_000,
      },
      async () => {
        download.finish();
        await settle();
        await McpServerModel.delete(server.id);
      },
    );

    await settle();
    await settle();
    expect(engine.containers.size).toBe(0);
  });

  test("an image removed again before the start is downloaded again", async () => {
    let downloads = 0;
    engine.pull = async () => {
      downloads++;
      // The first one is gone by the time the server starts.
      if (downloads === 1) setTimeout(() => engine.images.clear(), 0);
    };
    await manager.startServer(server);

    await vi.waitFor(() => expect(engine.containers.size).toBe(1));
  });

  test("starting up leaves deployment names for Kubernetes to choose", async () => {
    engine.images.add(IMAGE);
    await manager.start();
    await manager.deploymentNamesAdopted;

    expect(
      (await McpServerModel.findById(server.id))?.deploymentName,
    ).toBeNull();
    await manager.shutdown();
  });

  test("a failed download is the server's error", async () => {
    engine.pull = async () => {
      throw new Error("manifest unknown");
    };
    await manager.startServer(server);
    const workload = await manager.getOrLoadDeployment(server.id);

    await expect(workload?.waitForDeploymentReady(3, 10)).rejects.toThrow(
      `Could not pull the image ${IMAGE}: manifest unknown`,
    );
  });

  test("a restart whose image cannot be pulled leaves the old container serving", async () => {
    engine.images.add(IMAGE);
    await manager.startServer(server);
    const [before] = engine.containers.keys();
    engine.pull = async () => {
      throw new Error("registry is down");
    };

    await expect(
      manager.restartServer(server.id, { freshImagePull: true }),
    ).rejects.toThrow("registry is down");

    expect([...engine.containers.keys()]).toEqual([before]);
  });

  test("a restart replaces the container", async () => {
    engine.images.add(IMAGE);
    await manager.startServer(server);
    const [before] = engine.containers.keys();

    await manager.restartServer(server.id);

    expect(engine.containers.size).toBe(1);
    expect([...engine.containers.keys()]).not.toEqual([before]);
  });

  test("a second process adopts the running container", async () => {
    engine.images.add(IMAGE);
    await manager.startServer(server);
    const before = [...engine.containers.keys()];

    await new McpServerRuntimeManager().startServer(server);

    expect([...engine.containers.keys()]).toEqual(before);
  });

  test("a process that looked before the server ran finds its address later", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    engine.images.add(IMAGE);
    const { id: catalogId } = await makeInternalMcpCatalog({
      organizationId: catalogItem.organizationId ?? undefined,
      serverType: "local",
      localConfig: { dockerImage: IMAGE, transportType: "streamable-http" },
    });
    const http = (await makeMcpServer({ catalogId })) as McpServer;
    const worker = new McpServerRuntimeManager();
    expect(await worker.getHttpEndpointUrl(http.id)).toBeUndefined();

    await manager.startServer(http);

    expect(await worker.getHttpEndpointUrl(http.id)).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/mcp$/,
    );
  });

  test("installs of a shared server use one container, which goes with the last of them", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    engine.images.add(IMAGE);
    const shared = await makeInternalMcpCatalog({
      organizationId: catalogItem.organizationId ?? undefined,
      serverType: "local",
      multitenant: true,
      localConfig: { dockerImage: IMAGE },
    });
    const first = (await makeMcpServer({ catalogId: shared.id })) as McpServer;
    const second = (await makeMcpServer({ catalogId: shared.id })) as McpServer;

    await Promise.all([
      manager.startServer(first),
      manager.startServer(second),
    ]);
    expect([...engine.containers.values()]).toMatchObject([
      { labels: { [DOCKER_LABELS.workload]: shared.id } },
    ]);

    await manager.removeMcpServer(first.id);
    await McpServerModel.delete(first.id);
    expect(engine.containers.size).toBe(1);
    await manager.removeMcpServer(second.id);
    expect(engine.containers.size).toBe(0);
  });

  test("a setting only Kubernetes has stops the start and is named", async () => {
    engine.images.add(IMAGE);
    await InternalMcpCatalogModel.update(catalogItem.id, {
      localConfig: { dockerImage: IMAGE, serviceAccount: "operator" },
    });

    await expect(manager.startServer(server)).rejects.toThrow(
      'The service account "operator" needs Kubernetes',
    );
    expect(engine.containers.size).toBe(0);
    expect(manager.statusSummary.mcpServers[server.id]?.state).toBe("failed");
  });
});

// =============================================================================
// Internal helpers
// =============================================================================

function holdPull(): { finish: () => void } {
  let finish = () => {};
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  engine.pull = () => held;
  return { finish };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 300));
}
