import type {
  ClusterLeaseGuard,
  EnvironmentModel,
  InternalMcpCatalogModel,
  OrganizationModel,
} from "@/models";
import type { EffectiveNetworkPolicy, McpServer } from "@/types";
import type { InstallValues } from "./container-environment";
import type { McpServerEgress } from "./k8s-deployment";
import type { McpWorkload } from "./workload";

/**
 * Where local MCP servers run. The runtime manager decides what should run and
 * when: installs, secrets, credentials, shared servers, leases and restarts.
 * The backend owns the connection to the container platform and everything the
 * platform needs around a server.
 */
export interface McpRuntimeBackend {
  /** Whether servers can be started. False before `load` and after it failed. */
  readonly isReady: boolean;

  /** Prepares the platform client. Contacts nothing and never throws. */
  load(): BackendLoadOutcome;
  /** Waits for a platform that is still being set up, then loads. */
  loadWhenAvailable(isStopped: () => boolean): Promise<BackendLoadOutcome>;
  /** Waits for a pending `load`. Throws when it takes too long. */
  waitUntilReady(): Promise<void>;
  /** Checks that the platform answers. Changes nothing on it. */
  connect(): Promise<void>;

  /** Where a catalog item's servers run, such as a Kubernetes namespace. */
  resolvePlacement(
    catalogItem: CatalogItem | undefined,
    known?: PlacementRows,
  ): Promise<string>;
  /** Builds the handle only; nothing starts. */
  createWorkload(params: CreateWorkloadParams): Promise<McpWorkload>;
  /** One value per physical workload, the same for every install sharing it. */
  physicalKey(workload: McpWorkload): string;
  startWorkload(
    workload: McpWorkload,
    params: {
      /** Values of the server's secret environment variables and files. */
      secretData: Record<string, string> | undefined;
      /** Registry passwords by the key they have in the catalog's secret. */
      registryPasswords: Record<string, string>;
      catalogItem: CatalogItem;
      lease: WorkloadLease;
    },
  ): Promise<StartedWorkload>;
  /**
   * Gets a server's image before the running workload is stopped for it.
   * Missing where the platform pulls images on its own.
   */
  prepareImage?(
    catalogItem: CatalogItem,
    options: { fresh: boolean },
  ): Promise<void>;
  /** Re-applies the workload's network policy without restarting it. */
  applyNetworkPolicy(
    workload: McpWorkload,
    lease: WorkloadLease,
  ): Promise<void>;
  /** The instance that exists now, or null. */
  readInstance(workload: McpWorkload): Promise<WorkloadInstance | null>;
  /** Waits for a deleted workload's processes to exit, then forces them. */
  awaitTermination(
    workload: McpWorkload,
    params: { selectorId: string; mcpServerId: string; lease: WorkloadLease },
  ): Promise<WorkloadTermination>;

  /**
   * Workloads present on the platform, by the id of the server or shared
   * catalog item they belong to.
   */
  listWorkloads(
    catalogItems: CatalogItem[],
  ): Promise<Map<string, Array<{ name: string; createdAt?: Date }>>>;
  /**
   * Starts the periodic cleanup. It deletes, so the manager calls it only
   * after installs and network policies are reconciled.
   */
  startMaintenance(installedServers: McpServer[]): void;

  /** Whether `startWatching` was called and not stopped. */
  readonly watchStarted: boolean;
  /** Whether every change is currently reported, so polling can slow down. */
  readonly isWatching: boolean;
  startWatching(loaded: Iterable<McpWorkload>): void;
  /** Adds a workload that may live where nothing is watched yet. */
  watch(workload: McpWorkload): void;
  stopWatching(): void;
  /** Stops the periodic cleanup. */
  stopMaintenance(): void;

  /** Commands an operator can run. The workload is missing when not loaded. */
  logsCommand(params: {
    mcpServerId: string;
    workload: McpWorkload | undefined;
    lines: number;
    follow: boolean;
  }): string;
  describeCommand(params: {
    mcpServerId: string;
    workload: McpWorkload | undefined;
  }): string;
  execCommand(params: {
    mcpServerId: string;
    workload: McpWorkload | undefined;
  }): string;
}

/** What a backend needs from the manager. */
export interface McpRuntimeBackendHost {
  /** Something changed on the platform. Called in bursts. */
  onWorkloadsChanged(): void;
  /** Removes a server's workload from a placement it no longer belongs to. */
  removeFromPlacement(mcpServerId: string, placement: string): Promise<void>;
}

/** `pending`: the platform's configuration does not exist yet. */
export type BackendLoadOutcome = "loaded" | "pending" | "failed" | "stopped";

export type CatalogItem = Awaited<
  ReturnType<typeof InternalMcpCatalogModel.findById>
>;

/** Rows the caller already read, by id. */
export type PlacementRows = {
  environmentsById: Map<
    string,
    Awaited<ReturnType<typeof EnvironmentModel.findById>>
  >;
  organizationsById: Map<
    string,
    Awaited<ReturnType<typeof OrganizationModel.getById>>
  >;
};

export type WorkloadLease = Pick<
  ClusterLeaseGuard,
  "assertOwned" | "runFencedMutation"
>;

export type CreateWorkloadParams = InstallValues & {
  mcpServer: McpServer;
  catalogItem: CatalogItem;
  placement: string;
  /** Workloads created with the same rows see the same platform capabilities. */
  known?: PlacementRows;
  effectiveNetworkPolicy: EffectiveNetworkPolicy | null;
  credentialExpiresAt?: number | null;
  egress?: McpServerEgress | null;
};

export type StartedWorkload = {
  /**
   * Set when the start cannot go on yet, such as for an image download. The
   * caller waits without a lease, then starts the workload again.
   */
  waitingFor?: Promise<void>;
};

export type WorkloadInstance = {
  /** Different for every recreated instance of the same workload. */
  id: string | undefined;
  createdAt: Date | undefined;
  /** Serving, or asleep on purpose and able to serve. */
  recovered: boolean;
};

export type WorkloadTermination =
  | { outcome: "terminated" }
  | { outcome: "force-killed"; pods: string[] }
  | { outcome: "unverified"; reason: string };
