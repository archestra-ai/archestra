import { setTimeout as sleep } from "node:timers/promises";
import config from "@/config";
import type { InstallValues } from "@/k8s/mcp-server-runtime/container-environment";
import { getMcpImagePullPolicy } from "@/k8s/mcp-server-runtime/image-pull-policy";
import K8sDeployment, {
  McpServerDeploymentFailedError,
  McpServerReadinessTimeoutError,
} from "@/k8s/mcp-server-runtime/k8s-deployment";
import { loadRegistryPasswords } from "@/k8s/mcp-server-runtime/registry-passwords";
import type {
  StartedWorkload,
  WorkloadInstance,
  WorkloadLease,
} from "@/k8s/mcp-server-runtime/runtime-backend";
import type { K8sDeploymentStatusSummary } from "@/k8s/mcp-server-runtime/schemas";
import type {
  ExecSession,
  McpWorkload,
  RunningMcpImage,
  StdioTarget,
  StopWorkloadOptions,
} from "@/k8s/mcp-server-runtime/workload";
import logger from "@/logging";
import { InternalMcpCatalogModel } from "@/models";
import type {
  EffectiveNetworkPolicy,
  InternalMcpCatalog,
  McpServer,
} from "@/types";
import { resolveMcpServerResources } from "@/utils/mcp-server-resources";
import {
  buildContainerName,
  buildContainerSpec,
  DOCKER_LABELS,
  type EgressMode,
  packSecretFiles,
  STOP_GRACE_SECONDS,
} from "./container-spec";
import type { DockerContainer, DockerNetwork } from "./docker-client";
import {
  type DockerEngine,
  isClosedNetwork,
  isOpenNetworkOf,
} from "./docker-engine";
import {
  createDockerExecSession,
  createDockerStdioTarget,
} from "./docker-streams";
import { type ImageStore, registryDigest, registryLogins } from "./image-store";
import { followContainerLogs } from "./log-follower";
import { assertRunsOnDocker } from "./settings-check";

/**
 * One local MCP server as a Docker container. The container is found by its
 * labels, never by its name, and is the only record of what runs: nothing here
 * outlives a restart of Archestra except on the engine.
 */
export class DockerWorkload implements McpWorkload {
  private readonly mcpServer: McpServer;
  private readonly catalogItem: InternalMcpCatalog | null;
  private readonly installValues: InstallValues;
  private readonly engine: DockerEngine;
  private readonly images: ImageStore;
  private networkPolicy: EffectiveNetworkPolicy | null;
  private freshImage = false;

  private state: keyof typeof STATE_MESSAGES = "not_created";
  private error: string | null = null;
  private container?: DockerContainer;
  private endpointUrl?: string;
  private pulling?: Promise<void>;
  /** The container this object last saw or started. */
  private knownContainerId?: string;
  private replaced = false;
  /** The last start found to answer, so one probe per start is enough. */
  private readyStart?: string;

  constructor(params: {
    engine: DockerEngine;
    images: ImageStore;
    mcpServer: McpServer;
    catalogItem: InternalMcpCatalog | null;
    installValues: InstallValues;
    networkPolicy: EffectiveNetworkPolicy | null;
  }) {
    this.engine = params.engine;
    this.images = params.images;
    this.mcpServer = params.mcpServer;
    this.catalogItem = params.catalogItem;
    this.installValues = params.installValues;
    this.networkPolicy = params.networkPolicy;
  }

  /** The server's id, or the catalog item's when its installs share it. */
  get id(): string {
    return this.catalogItem?.multitenant
      ? this.catalogItem.id
      : this.mcpServer.id;
  }

  get containerName(): string {
    if (this.container) return this.container.Name.replace(/^\//, "");
    const { catalogItem, mcpServer } = this;
    return buildContainerName({
      serverName: catalogItem?.multitenant ? catalogItem.name : mcpServer.name,
      installId: this.engine.installId,
      workloadId: this.id,
    });
  }

  get wasReplacedByAnotherProcess(): boolean {
    return this.replaced;
  }

  get statusSummary(): K8sDeploymentStatusSummary {
    return {
      state: this.state,
      message: this.pulling ? "Pulling the image" : STATE_MESSAGES[this.state],
      error: this.error,
      serverName: this.mcpServer.name,
      deploymentName: this.containerName,
      namespace: "",
      restartCount: this.container?.RestartCount ?? 0,
      podAge: this.container
        ? K8sDeployment.formatAge(new Date(this.container.Created))
        : undefined,
      podName: this.container ? this.containerName : undefined,
    };
  }

  setEffectiveNetworkPolicy(policy: EffectiveNetworkPolicy): void {
    this.networkPolicy = policy;
  }

  requestFreshImagePull(): void {
    this.freshImage = true;
  }

  /**
   * Makes the server's container exist and run. One that is there already is
   * kept, so a restart of Archestra interrupts nobody.
   */
  async start(params: {
    secretData: Record<string, string> | undefined;
    registryPasswords: Record<string, string>;
    lease: WorkloadLease;
  }): Promise<StartedWorkload> {
    const { lease } = params;
    const { client } = this.engine;
    this.error = null;
    this.state = "pending";
    try {
      const catalogItem = this.catalogItem;
      if (!catalogItem?.localConfig) {
        throw new Error(
          `Local config not found for MCP server ${this.mcpServer.name}`,
        );
      }
      await assertRunsOnDocker(catalogItem, this.networkPolicy);
      const existing = await this.find();
      const { selfId } = await this.engine.connect();
      if (this.egress === "closed" && this.servesHttp && !selfId) {
        throw new Error(
          "Egress can't be turned off for an HTTP server while Archestra runs outside Docker, because Archestra could not reach the server. Run Archestra in a container, or use stdio.",
        );
      }

      if (existing && (await this.isUsable(existing))) {
        if (!existing.State.Running) {
          await lease.runFencedMutation(() =>
            client.startContainer(existing.Id),
          );
        }
        await this.follow(existing.Id);
        return {};
      }
      if (existing && this.egress === "closed") {
        // It must not keep its way out while the new image downloads.
        await this.remove(lease.runFencedMutation);
      }

      const policy = getMcpImagePullPolicy(this.image, {
        configured: catalogItem.localConfig.imagePullPolicy,
        forceFreshPull: this.freshImage,
      });
      if (await this.images.needsPull(this.image, policy, catalogItem.id)) {
        return { waitingFor: this.pullImage(params.registryPasswords) };
      }

      await this.remove(lease.runFencedMutation);
      if (this.egress === "open") {
        // Left from when it was off. Docker has few networks to give, but one
        // that stays for now is no reason not to start.
        await this.engine
          .removeClosedNetworks(this.id, lease.runFencedMutation)
          .catch((error) => {
            logger.warn(
              { err: error, workloadId: this.id },
              "Failed to remove the closed network of an MCP server",
            );
          });
      }
      await this.create(params);
      return {};
    } catch (error) {
      this.fail(error);
      throw error;
    }
  }

  /**
   * Stops a container that has a way out its policy no longer allows. Giving
   * it the right network takes a new container, which `start` creates.
   */
  async enforceNetworkPolicy(lease: WorkloadLease): Promise<void> {
    if (this.egress === "open") return;
    const container = await this.find();
    if (!container || (await this.isOnRightNetwork(container))) return;
    await this.remove(lease.runFencedMutation);
    this.fail(
      new Error("Stopped, because egress is off now. Restart the server."),
    );
  }

  async stopDeployment(options?: StopWorkloadOptions): Promise<void> {
    await options?.assertOwned?.();
    await this.remove(options?.runFencedMutation);
    this.state = "not_created";
    this.error = null;
  }

  async removeDeployment(options?: {
    runFencedMutation?: WorkloadLease["runFencedMutation"];
  }): Promise<void> {
    await this.stopDeployment(options);
    await this.engine.removeClosedNetworks(this.id, options?.runFencedMutation);
  }

  async waitForDeploymentReady(
    maxAttempts = 60,
    intervalMs = 2000,
  ): Promise<void> {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      // A download takes as long as it takes, and ends on its own when stuck.
      await this.pulling?.catch(() => {});
      await this.refreshState();
      if (this.state === "running") return;
      const crashes = this.container?.RestartCount ?? 0;
      if (
        this.state === "failed" &&
        (!this.container || crashes >= CRASHES_BEFORE_GIVING_UP)
      ) {
        throw new McpServerDeploymentFailedError(
          `MCP server ${this.mcpServer.name} failed: ${this.error}`,
        );
      }
      await sleep(intervalMs);
    }
    throw new McpServerReadinessTimeoutError(
      this.containerName,
      maxAttempts,
      null,
    );
  }

  async refreshState(): Promise<void> {
    if (this.pulling) return;
    try {
      const container = await this.find();
      if (!container) {
        this.endpointUrl = undefined;
        // What stopped the last start is still the reason nothing runs.
        if (!this.error) this.state = "not_created";
        return;
      }
      await this.observe(container);
    } catch (error) {
      logger.warn(
        { err: error, container: this.containerName },
        "Failed to read the state of an MCP server container",
      );
    }
  }

  async usesStreamableHttp(): Promise<boolean> {
    return this.servesHttp;
  }

  async resolveHttpEndpoint(): Promise<void> {
    const container = await this.find();
    if (!container) return;
    this.knownContainerId = container.Id;
    await this.tryUpdateEndpoint(container);
  }

  getHttpEndpointUrl(): string | undefined {
    return this.endpointUrl;
  }

  async getStdioTarget(): Promise<StdioTarget | undefined> {
    const container = await this.find();
    if (!container || !isUp(container)) return undefined;
    return createDockerStdioTarget({
      client: this.engine.client,
      containerId: container.Id,
      name: this.containerName,
    });
  }

  async hasRunningPod(): Promise<boolean> {
    const container = await this.find();
    return Boolean(container && isUp(container));
  }

  async getRecentLogs(lines: number): Promise<string> {
    const container = await this.find();
    if (!container) return "The server has no container";
    return this.engine.client.readLogs(container.Id, lines);
  }

  async streamLogs(
    output: NodeJS.WritableStream,
    lines: number,
    signal?: AbortSignal,
  ): Promise<void> {
    followContainerLogs({
      client: this.engine.client,
      find: () => this.find(),
      output,
      lines,
      signal,
    });
  }

  async execIntoContainer(
    ...[stdin, stdout]: Parameters<McpWorkload["execIntoContainer"]>
  ): Promise<ExecSession> {
    const container = await this.find();
    if (!container || !isUp(container)) {
      throw new Error("The server's container is not running");
    }
    return createDockerExecSession({
      client: this.engine.client,
      containerId: container.Id,
      name: this.containerName,
      stdin,
      stdout,
    });
  }

  async readRunningImage(): Promise<RunningMcpImage | null> {
    const container = await this.find();
    if (!container || !isUp(container)) return null;
    const { Image: image } = container.Config;
    const local = await this.engine.client.inspectImage(container.Image);
    const digest = registryDigest(image, local?.RepoDigests ?? null);
    if (!digest) return null;
    const { imagePullPolicy, imagePullSecrets } =
      this.catalogItem?.localConfig ?? {};
    return {
      image,
      digest,
      pullPolicy: getMcpImagePullPolicy(image, { configured: imagePullPolicy }),
      pullSecretNames: imagePullSecrets?.length ? [CATALOG_LOGINS] : [],
    };
  }

  async readImagePullSecretConfigs(): Promise<string[]> {
    const logins = registryLogins(
      this.catalogItem?.localConfig?.imagePullSecrets,
      await loadRegistryPasswords(this.catalogItem),
    );
    return logins.map(({ serveraddress, username, password }) =>
      JSON.stringify({ auths: { [serveraddress]: { username, password } } }),
    );
  }

  async readInstance(): Promise<WorkloadInstance | null> {
    const container = await this.find();
    if (!container) return null;
    await this.observe(container);
    return {
      id: container.Id,
      createdAt: new Date(container.Created),
      recovered: this.state === "running",
    };
  }

  private get egress(): EgressMode {
    return this.networkPolicy?.policy?.egressMode === "off" ? "closed" : "open";
  }

  private get environmentId(): string | null {
    return this.catalogItem?.environmentId ?? null;
  }

  private get image(): string {
    return imageOf(this.catalogItem);
  }

  /** What the container runs, or what the next one will. */
  private get servesHttp(): boolean {
    return this.container
      ? DOCKER_LABELS.httpPort in (this.container.Config.Labels ?? {})
      : this.catalogItem?.localConfig?.transportType === "streamable-http";
  }

  private async find(): Promise<DockerContainer | undefined> {
    const { client } = this.engine;
    const [newest] = await this.list();
    this.container = newest && (await client.inspectContainer(newest.Id));
    return this.container;
  }

  /** Newest first. More than one is left only by an interrupted replacement. */
  private async list() {
    const containers = await this.engine.client.listContainers(
      await this.engine.ownLabels({ [DOCKER_LABELS.workload]: this.id }),
    );
    return containers.sort((a, b) => b.Created - a.Created);
  }

  /** Whether a container found on the engine can go on serving as it is. */
  private async isUsable(container: DockerContainer): Promise<boolean> {
    // Created but never started: an earlier start was cut short, and the
    // secret files may be missing.
    if (container.State.StartedAt.startsWith("0001-")) return false;
    if (["dead", "removing"].includes(container.State.Status)) return false;
    // A server on the default image follows an update of that image.
    const isOnDefaultImage = !this.catalogItem?.localConfig?.dockerImage;
    if (isOnDefaultImage && container.Config.Image !== this.image) return false;

    const { selfId } = await this.engine.connect();
    const isPublished =
      Object.keys(container.HostConfig.PortBindings ?? {}).length > 0;
    if (isPublished !== (this.servesHttp && !selfId)) return false;
    return this.isOnRightNetwork(container);
  }

  private async isOnRightNetwork(container: DockerContainer): Promise<boolean> {
    if (container.Config.Labels?.[DOCKER_LABELS.egress] !== this.egress) {
      return false;
    }
    const network = await this.findOwnNetwork(container);
    if (!network) return false;
    if (this.egress === "open") {
      return isOpenNetworkOf(network, this.environmentId);
    }
    const { Networks } = container.NetworkSettings;
    return Object.keys(Networks).length === 1 && isClosedNetwork(network);
  }

  /** Somebody may have added the container to networks of their own. */
  private async findOwnNetwork(
    container: DockerContainer,
  ): Promise<DockerNetwork | undefined> {
    const { installId } = await this.engine.connect();
    const networks = await Promise.all(
      Object.values(container.NetworkSettings.Networks)
        .filter(({ NetworkID }) => NetworkID)
        .map(({ NetworkID }) => this.engine.client.inspectNetwork(NetworkID)),
    );
    return networks.find(
      (network) => network?.Labels?.[DOCKER_LABELS.install] === installId,
    );
  }

  private pullImage(registryPasswords: Record<string, string>): Promise<void> {
    const pull = this.images
      .pull(
        this.image,
        registryLogins(
          this.catalogItem?.localConfig?.imagePullSecrets,
          registryPasswords,
        ),
        this.catalogItem?.id ?? this.id,
      )
      .catch((error) => {
        this.fail(error);
        throw error;
      })
      .finally(() => {
        this.pulling = undefined;
      });
    this.pulling = pull;
    return pull;
  }

  private async create({
    secretData,
    lease,
  }: {
    secretData: Record<string, string> | undefined;
    lease: WorkloadLease;
  }): Promise<void> {
    const { engine, catalogItem, id, egress } = this;
    const { client } = engine;
    if (!catalogItem) return;
    const { selfId, installId } = await engine.connect();
    const network =
      egress === "closed"
        ? await engine.closedNetwork(id)
        : await engine.openNetwork(this.environmentId);
    const { servesHttp } = this;
    const loopbackPort =
      servesHttp && !selfId ? await engine.loopbackPort(id) : undefined;
    const { body, secretFiles } = buildContainerSpec({
      image: this.image,
      catalogItem,
      installValues: this.installValues,
      secretData,
      resources: resolveMcpServerResources(
        await InternalMcpCatalogModel.resolveRuntimeResources(
          catalogItem.localConfig ?? {},
          catalogItem.organizationId,
        ),
        catalogItem.id,
      ),
      labels: {
        [DOCKER_LABELS.install]: installId,
        [DOCKER_LABELS.workload]: id,
        [DOCKER_LABELS.serverName]: this.mcpServer.name,
        [DOCKER_LABELS.egress]: egress,
        ...(servesHttp && {
          [DOCKER_LABELS.httpPort]: String(
            catalogItem.localConfig?.httpPort || DEFAULT_HTTP_PORT,
          ),
        }),
        ...(loopbackPort && {
          [DOCKER_LABELS.loopbackPort]: String(loopbackPort),
        }),
      },
      network: network.Id,
      loopbackPort,
      isArchestraOnHost: !selfId,
    });

    const { Id } = await lease.runFencedMutation(() =>
      client.createContainer(this.containerName, body),
    );
    try {
      if (secretFiles.length > 0) {
        await client.putArchive(Id, "/", packSecretFiles(secretFiles));
      }
      await lease.runFencedMutation(() => client.startContainer(Id));
    } catch (error) {
      // It would hold secrets and never run.
      await client.removeContainer(Id).catch(() => {});
      throw error;
    }
    this.freshImage = false;
    await this.follow(Id);
    logger.info(
      { mcpServerId: this.mcpServer.id, container: this.containerName },
      "Started MCP server container",
    );
  }

  private async follow(containerId: string): Promise<void> {
    this.knownContainerId = containerId;
    const container = await this.engine.client.inspectContainer(containerId);
    if (!container) return;
    this.container = container;
    await this.updateEndpoint(container);
  }

  /** Removes the containers that exist now, never one created meanwhile. */
  private async remove(
    runFenced?: WorkloadLease["runFencedMutation"],
  ): Promise<void> {
    const { client } = this.engine;
    const fenced = <T>(mutation: () => Promise<T>) =>
      runFenced ? runFenced(mutation) : mutation();
    const containers = await this.list();
    // Still the owner after listing, so none of these is a successor's. Not
    // around the stop: that takes seconds and would hold up the renewal.
    await fenced(async () => {});
    for (const { Id } of containers) {
      await client.stopContainer(Id, STOP_GRACE_SECONDS);
      await fenced(() => client.removeContainer(Id));
    }
    this.container = undefined;
    this.endpointUrl = undefined;
    this.readyStart = undefined;
  }

  private async updateEndpoint(container: DockerContainer): Promise<void> {
    const labels = container.Config.Labels ?? {};
    const port = labels[DOCKER_LABELS.httpPort];
    if (!port) {
      this.endpointUrl = undefined;
      return;
    }
    const path = this.catalogItem?.localConfig?.httpPath || "/mcp";
    const { selfId } = await this.engine.connect();
    if (!selfId) {
      this.endpointUrl = `http://127.0.0.1:${labels[DOCKER_LABELS.loopbackPort]}${path}`;
      return;
    }
    const network = await this.findOwnNetwork(container);
    if (network) await this.engine.join(network.Id);
    this.endpointUrl = `http://${container.Name.replace(/^\//, "")}:${port}${path}`;
  }

  /**
   * For looking at a container. One that cannot be reached now can still be
   * stopped or replaced, and the next look tries again.
   */
  private async tryUpdateEndpoint(container: DockerContainer): Promise<void> {
    try {
      await this.updateEndpoint(container);
    } catch (error) {
      logger.warn(
        { err: error, container: this.containerName },
        "Could not resolve the address of an MCP server container",
      );
    }
  }

  private async observe(container: DockerContainer): Promise<void> {
    if (this.knownContainerId && this.knownContainerId !== container.Id) {
      this.replaced = true;
    }
    this.knownContainerId ??= container.Id;
    if (!this.endpointUrl) await this.tryUpdateEndpoint(container);

    if (container.State.Status === "created") {
      this.state = "pending";
      return;
    }
    if (!isUp(container)) {
      this.state = "failed";
      this.error = await this.describeExit(container);
      return;
    }
    if (await this.isReady(container)) {
      this.state = "running";
      this.error = null;
    } else if (this.state !== "failed" || container.RestartCount === 0) {
      // Between two crashes it stays failed, with the reason it crashed for.
      this.state = "pending";
    }
  }

  private async isReady(container: DockerContainer): Promise<boolean> {
    const start = `${container.Id} ${container.State.StartedAt}`;
    if (this.readyStart === start) return true;
    const upMs = Date.now() - Date.parse(container.State.StartedAt);
    const settledMs =
      container.RestartCount > 0 ? SETTLED_AFTER_CRASH_MS : SETTLED_MS;
    if (upMs < settledMs) return false;
    if (
      this.servesHttp &&
      !(this.endpointUrl && (await answersHttp(this.endpointUrl)))
    )
      return false;
    this.readyStart = start;
    return true;
  }

  private async describeExit(container: DockerContainer): Promise<string> {
    const { OOMKilled, ExitCode, Error: reason } = container.State;
    const cause = OOMKilled
      ? "The server ran out of memory. Give it a larger runtime size."
      : `The server exited with code ${ExitCode}.`;
    const logs = await this.engine.client
      .readLogs(container.Id, EXIT_LOG_LINES)
      .catch(() => "");
    const output = withoutRepeats(logs.trim()).slice(-EXIT_LOG_CHARACTERS);
    return [cause, reason, output].filter(Boolean).join("\n");
  }

  private fail(error: unknown): void {
    this.state = "failed";
    this.error = error instanceof Error ? error.message : String(error);
  }
}

// =============================================================================
// Internal helpers
// =============================================================================

/**
 * The output once, when every start of a crashing server printed the same.
 * Docker's start times are too rough to read the logs of one start only.
 */
function withoutRepeats(logs: string): string {
  const lines = logs.split("\n");
  for (let size = 1; size <= lines.length / 2; size++) {
    if (lines.every((line, i) => i < size || line === lines[i - size])) {
      return lines.slice(-size).join("\n");
    }
  }
  return logs;
}

/** What a catalog item's server runs. */
export function imageOf(catalogItem: InternalMcpCatalog | null): string {
  return (
    catalogItem?.localConfig?.dockerImage ||
    config.orchestrator.mcpServerBaseImage
  );
}

const DEFAULT_HTTP_PORT = 8080;
/** Stands for the logins saved in the catalog item: Docker has no named ones. */
const CATALOG_LOGINS = "catalog";
const CRASHES_BEFORE_GIVING_UP = 3;
const SETTLED_MS = 2_000;
const SETTLED_AFTER_CRASH_MS = 10_000;
const HTTP_PROBE_TIMEOUT_MS = 2_000;
const EXIT_LOG_LINES = 10;
const EXIT_LOG_CHARACTERS = 1_000;

const STATE_MESSAGES = {
  not_created: "Container not created",
  pending: "Container is starting",
  running: "Container is running",
  failed: "Container failed",
};

function isUp({ State }: DockerContainer): boolean {
  return State.Running && !State.Restarting;
}

/**
 * Any answer counts. A bare TCP connection does not: Docker accepts one on a
 * published port before the server listens.
 */
async function answersHttp(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, {
      // The server must not send Archestra somewhere else.
      redirect: "manual",
      signal: AbortSignal.timeout(HTTP_PROBE_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return true;
  } catch (error) {
    // It took the request and is slow to answer, as an event stream may be.
    return error instanceof Error && error.name === "TimeoutError";
  }
}
