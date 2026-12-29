import { setTimeout as sleep } from "node:timers/promises";
import {
  MCP_DEPLOYMENT_TRANSITION_DEADLINE_MS,
  MCP_DEPLOYMENT_TRANSITION_LEASE_SCOPE,
} from "@/k8s/mcp-server-runtime/deployment-transition";
import { getMcpImagePullPolicy } from "@/k8s/mcp-server-runtime/image-pull-policy";
import { loadRegistryPasswords } from "@/k8s/mcp-server-runtime/registry-passwords";
import type {
  BackendLoadOutcome,
  CatalogItem,
  CreateWorkloadParams,
  McpRuntimeBackend,
  McpRuntimeBackendHost,
  StartedWorkload,
  WorkloadInstance,
  WorkloadLease,
  WorkloadTermination,
} from "@/k8s/mcp-server-runtime/runtime-backend";
import type { McpWorkload } from "@/k8s/mcp-server-runtime/workload";
import logger from "@/logging";
import {
  EnvironmentModel,
  InternalMcpCatalogModel,
  McpDeploymentLeaseModel,
  McpServerModel,
  OrganizationModel,
} from "@/models";
import { DOCKER_LABELS } from "./container-spec";
import { DEFAULT_ENVIRONMENT, DockerEngine } from "./docker-engine";
import { DockerWorkload, imageOf } from "./docker-workload";
import { ImageStore, registryLogins } from "./image-store";

/**
 * Runs local MCP servers as containers on one Docker host. It needs none of
 * what the Kubernetes backend sets up around a server: a container carries its
 * own configuration, and Docker brings it back after a crash or a restart.
 */
export class DockerRuntimeBackend implements McpRuntimeBackend {
  private engine?: DockerEngine;
  private images?: ImageStore;
  private cleanupTimer?: NodeJS.Timeout;
  private watcher?: AbortController;
  private isStreamOpen = false;

  constructor(
    private readonly host: Pick<McpRuntimeBackendHost, "onWorkloadsChanged">,
  ) {}

  get isReady(): boolean {
    return Boolean(this.engine);
  }

  load(): BackendLoadOutcome {
    try {
      this.engine = new DockerEngine(readInstallId);
      this.images = new ImageStore(this.engine.client);
      return "loaded";
    } catch (error) {
      logger.error({ err: error }, "Failed to load the Docker configuration");
      return "failed";
    }
  }

  async loadWhenAvailable(): Promise<BackendLoadOutcome> {
    return this.load();
  }

  async waitUntilReady(): Promise<void> {}

  async connect(): Promise<void> {
    await this.requireEngine().connect();
  }

  async resolvePlacement(): Promise<string> {
    return "";
  }

  async createWorkload(params: CreateWorkloadParams): Promise<McpWorkload> {
    const { images } = this;
    if (!images) throw new Error("Docker is not configured");
    return new DockerWorkload({
      engine: this.requireEngine(),
      images,
      mcpServer: params.mcpServer,
      catalogItem: params.catalogItem ?? null,
      installValues: {
        environmentValues: params.environmentValues,
        userConfigValues: params.userConfigValues,
      },
      networkPolicy: params.effectiveNetworkPolicy,
    });
  }

  physicalKey(workload: McpWorkload): string {
    return physicalKeyOf(asDocker(workload).id);
  }

  async startWorkload(
    workload: McpWorkload,
    params: Parameters<McpRuntimeBackend["startWorkload"]>[1],
  ): Promise<StartedWorkload> {
    return asDocker(workload).start(params);
  }

  /**
   * Has the image on the host before a running server is stopped for it, so a
   * registry that is down or a mistyped name does not take the server away.
   */
  async prepareImage(
    catalogItem: CatalogItem,
    { fresh }: { fresh: boolean },
  ): Promise<void> {
    const { images } = this;
    if (!images || !catalogItem?.localConfig) return;
    const image = imageOf(catalogItem);
    const policy = getMcpImagePullPolicy(image, {
      configured: catalogItem.localConfig.imagePullPolicy,
      forceFreshPull: fresh,
    });
    if (policy !== "Always" && !(await images.needsPull(image, policy))) return;
    await images.pull(
      image,
      registryLogins(
        catalogItem.localConfig.imagePullSecrets,
        await loadRegistryPasswords(catalogItem),
      ),
      catalogItem.id,
    );
  }

  async applyNetworkPolicy(
    workload: McpWorkload,
    lease: WorkloadLease,
  ): Promise<void> {
    await asDocker(workload).enforceNetworkPolicy(lease);
  }

  async readInstance(workload: McpWorkload): Promise<WorkloadInstance | null> {
    return asDocker(workload).readInstance();
  }

  /** Stopping a container removes it, by force when it ignores the signal. */
  async awaitTermination(workload: McpWorkload): Promise<WorkloadTermination> {
    try {
      const left = await asDocker(workload).readInstance();
      return left
        ? { outcome: "unverified", reason: "its container still exists" }
        : { outcome: "terminated" };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { outcome: "unverified", reason };
    }
  }

  /** Containers are found by label, so there is no name to adopt from them. */
  async listWorkloads(): ReturnType<McpRuntimeBackend["listWorkloads"]> {
    return new Map();
  }

  startMaintenance(): void {
    this.stopMaintenance();
    const cleanUp = () => {
      this.removeOrphans().catch((error) => {
        logger.warn({ err: error }, "Failed to clean up MCP containers");
      });
    };
    cleanUp();
    this.cleanupTimer = setInterval(cleanUp, CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref();
  }

  stopMaintenance(): void {
    clearInterval(this.cleanupTimer);
    this.cleanupTimer = undefined;
  }

  get watchStarted(): boolean {
    return Boolean(this.watcher);
  }

  get isWatching(): boolean {
    return this.isStreamOpen;
  }

  startWatching(): void {
    if (this.watcher) return;
    this.watcher = new AbortController();
    void this.watchEvents(this.watcher.signal);
  }

  /** One event stream covers every container of this install. */
  watch(): void {}

  stopWatching(): void {
    this.watcher?.abort();
    this.watcher = undefined;
  }

  logsCommand({
    mcpServerId,
    workload,
    lines,
    follow,
  }: Parameters<McpRuntimeBackend["logsCommand"]>[0]): string {
    return `docker logs --tail ${lines}${follow ? " -f" : ""} ${target(mcpServerId, workload)}`;
  }

  describeCommand({
    mcpServerId,
    workload,
  }: Parameters<McpRuntimeBackend["describeCommand"]>[0]): string {
    return `docker inspect ${target(mcpServerId, workload)}`;
  }

  execCommand({
    mcpServerId,
    workload,
  }: Parameters<McpRuntimeBackend["execCommand"]>[0]): string {
    return `docker exec -it ${target(mcpServerId, workload)} /bin/sh`;
  }

  private requireEngine(): DockerEngine {
    if (!this.engine) throw new Error("Docker is not configured");
    return this.engine;
  }

  /** Removes what an uninstall that was cut short left on the engine. */
  private async removeOrphans(): Promise<void> {
    const engine = this.requireEngine();
    const { client } = engine;
    const labels = await engine.ownLabels();
    const networks = await client.listNetworks(labels);
    const ids = new Set(
      [...(await client.listContainers(labels)), ...networks]
        .map(({ Labels }) => Labels?.[DOCKER_LABELS.workload])
        .filter((id): id is string => Boolean(id)),
    );
    for (const id of ids) {
      // One that cannot be removed now must not keep the others.
      await this.removeOrphan(id).catch((error) => {
        logger.warn(
          { err: error, workloadId: id },
          "Failed to remove what an uninstalled MCP server left in Docker",
        );
      });
    }
    for (const { Id, Labels } of networks) {
      const environment = Labels?.[DOCKER_LABELS.environment];
      if (!environment || environment === DEFAULT_ENVIRONMENT) continue;
      // A server that is still there keeps it until it is started anew.
      if (await EnvironmentModel.findById(environment)) continue;
      await engine.removeOpenNetwork(Id).catch((error) => {
        logger.warn(
          { err: error, environmentId: environment },
          "Failed to remove the Docker network of a deleted environment",
        );
      });
    }
  }

  private async removeOrphan(id: string): Promise<void> {
    if (await isInstalled(id)) return;
    const engine = this.requireEngine();
    await McpDeploymentLeaseModel.withLeaseWhenAvailable(
      {
        scope: MCP_DEPLOYMENT_TRANSITION_LEASE_SCOPE,
        key: physicalKeyOf(id),
        timeoutMs: MCP_DEPLOYMENT_TRANSITION_DEADLINE_MS,
      },
      async (lease) => {
        // An install may have finished while this waited for the lease.
        if (await isInstalled(id)) return;
        const containers = await engine.client.listContainers(
          await engine.ownLabels({ [DOCKER_LABELS.workload]: id }),
        );
        for (const { Id, Names } of containers) {
          logger.info(
            { container: Names[0], workloadId: id },
            "Removing the container of an MCP server that is not installed",
          );
          await lease.runFencedMutation(() =>
            engine.client.removeContainer(Id),
          );
        }
        await engine.removeClosedNetworks(id, lease.runFencedMutation);
      },
    );
  }

  private async watchEvents(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const engine = this.requireEngine();
        await engine.client.watchEvents({
          filters: {
            type: ["container"],
            label: await engine.ownLabels(),
            event: WATCHED_EVENTS,
          },
          onOpen: () => {
            this.isStreamOpen = true;
            // Whatever happened while nobody listened.
            this.host.onWorkloadsChanged();
          },
          onEvent: () => this.host.onWorkloadsChanged(),
          signal,
        });
      } catch (error) {
        if (!signal.aborted) {
          logger.warn({ err: error }, "Lost the Docker event stream");
        }
      }
      this.isStreamOpen = false;
      await sleep(WATCH_RETRY_MS, undefined, { signal, ref: false }).catch(
        () => {},
      );
    }
  }
}

// =============================================================================
// Internal helpers
// =============================================================================

const CLEANUP_INTERVAL_MS = 10 * 60_000;
const WATCH_RETRY_MS = 5_000;
const WATCHED_EVENTS = ["create", "start", "die", "oom", "destroy"];

function asDocker(workload: McpWorkload): DockerWorkload {
  return workload as DockerWorkload;
}

function physicalKeyOf(workloadId: string): string {
  return `docker/${workloadId}`;
}

function target(
  mcpServerId: string,
  workload: McpWorkload | undefined,
): string {
  return (
    workload?.containerName ??
    `$(docker ps -aq --filter label=${DOCKER_LABELS.workload}=${mcpServerId})`
  );
}

/** Whether a server, or a catalog item whose installs share one, still exists. */
async function isInstalled(workloadId: string): Promise<boolean> {
  const [server] = await McpServerModel.findByIdsBasic([workloadId]);
  if (server) return true;
  const catalogItem = await InternalMcpCatalogModel.findById(workloadId);
  if (!catalogItem?.multitenant) return false;
  return (await McpServerModel.findByCatalogId(workloadId)).length > 0;
}

async function readInstallId(): Promise<string> {
  const id = await OrganizationModel.getOldestId();
  if (!id) throw new Error("Archestra has no organization yet");
  return id;
}
