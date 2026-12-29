import {
  type McpDeploymentState,
  PLAYWRIGHT_MCP_CATALOG_ID,
} from "@archestra/shared";
import config from "@/config";
import { DockerRuntimeBackend } from "@/docker/docker-backend";
import { resolveAgentRunEgress } from "@/k8s/agent-runtime/egress-image";
import {
  type AgentRuntimeEgressBundle,
  holdSshKeys,
  hostPlaceholder,
} from "@/k8s/agent-runtime/egress-sidecar";
import logger from "@/logging";
import {
  type ClusterLeaseGuard,
  ClusterLeaseHeldError,
  EnvironmentModel,
  InternalMcpCatalogModel,
  McpDeploymentLeaseModel,
  McpHttpSessionModel,
  McpServerModel,
  McpSharedEnvironmentReplicaModel,
  OrganizationModel,
} from "@/models";
import PlaywrightRuntimeModel from "@/models/playwright-runtime";
import { secretManager } from "@/secrets-manager";
import { resolveMcpCredentials } from "@/services/credentials";
import { resolveEffectiveNetworkPolicy } from "@/services/environments/network-policy";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// oxlint-disable-next-line no-restricted-imports -- runtime-gated EE model import
import { mcpActiveUseTracker } from "@/services/mcp-active-use.ee";
import type { EffectiveNetworkPolicy, McpServer } from "@/types";
// SPDX-SnippetEnd
import { ApiError } from "@/types";
import { trackBackgroundWork } from "@/utils/background-work";
import { mapWithConcurrency } from "@/utils/concurrency";
import {
  MCP_DEPLOYMENT_TRANSITION_DEADLINE_MS,
  MCP_DEPLOYMENT_TRANSITION_LEASE_SCOPE,
} from "./deployment-transition";
import {
  createHardResetStatusMarker,
  HARD_RESET_STATUS_MARKER_PREFIX,
  markHardResetTeardownComplete,
  parseHardResetStatusMarker,
  writeHardResetStatuses,
} from "./hard-reset-status";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// oxlint-disable-next-line no-restricted-imports -- runtime-gated EE model import
import {
  FOREIGN_RESUME_COOLDOWN_MAX_EXPONENT,
  FOREIGN_RESUME_LIMIT,
  type HibernationRuntimeHost,
  idleHibernationWindowSeconds,
  isIdleHibernationLicensedAndOffered,
  isIdleHibernationOffered,
  SWEEP_DEADLINE_MS,
  sweepIdleDeployments,
  wakeDeployment,
  wakeResponseBudgetMs,
  withDeadline,
} from "./hibernation.ee";
// SPDX-SnippetEnd
import K8sDeployment, { type McpServerEgress } from "./k8s-deployment";
import { KubernetesRuntimeBackend } from "./kubernetes-backend";
import type { PlatformCredentials } from "./platform-credential-guard";
import { loadRegistryPasswords } from "./registry-passwords";
import type {
  CatalogItem,
  McpRuntimeBackend,
  McpRuntimeBackendHost,
  PlacementRows,
  StartedWorkload,
  WorkloadTermination,
} from "./runtime-backend";
import type {
  AvailableTool,
  K8sRuntimeStatus,
  K8sRuntimeStatusSummary,
  McpServerContainerLogs,
} from "./schemas";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// oxlint-disable-next-line no-restricted-imports -- runtime-gated EE error import
import {
  McpServerWakeError,
  McpServerWakePendingError,
} from "./wake-errors.ee";
// SPDX-SnippetEnd
import type { ExecSession, McpWorkload, RunningMcpImage } from "./workload";

/**
 * What a hard reset actually did, reported back to the administrator who asked
 * for it. Structured rather than a success flag because the interesting part is
 * the detail: whether the old pod had to be force-killed (the deployment was
 * genuinely wedged, not merely slow), which sibling installs were swept up with
 * it, and which deployment was rebuilt.
 */
type McpServerHardResetResult = {
  mcpServerId: string;
  /** `namespace/name` of the Deployment that was destroyed and rebuilt. */
  physicalDeployment: string;
  /**
   * Every install whose derived runtime state was erased: the caller's, plus
   * every sibling sharing the physical deployment on a multitenant catalog.
   */
  resetServerIds: string[];
  teardown: WorkloadTermination;
  recreated:
    | false
    | { target: "shared-catalog-deployment"; catalogId: string }
    | { target: "install-deployment" };
  /**
   * Whether the rebuilt deployment is actually serving. Distinct from
   * `recreated`, which only says which Deployment was rebuilt: a recovery
   * action that reported success the moment a Deployment object existed would
   * call a crashlooping rebuild a recovery, and erase the very error the
   * administrator reached for the reset over.
   */
  rebuild: { outcome: "ready" } | { outcome: "not-ready"; reason: string };
};

type McpServerHardResetStart = {
  resetServerIds: string[];
  getStatusMarker: () => string;
};

type McpServerHardResetInFlight = {
  started: Promise<McpServerHardResetStart>;
  completion: Promise<McpServerHardResetResult>;
  acknowledgePending: (error?: unknown) => void;
  runFencedStatusWrite: ClusterLeaseGuard["runFencedMutation"];
  acknowledgeReporting: () => void;
};

/**
 * A hard reset that is under way, handed back as soon as its target is known
 * rather than when it finishes.
 *
 * The teardown-plus-rebuild takes minutes; no HTTP request may be held open
 * that long. So the reset is addressable before it settles: what it is acting
 * on is known up front and is true for the whole run, and `completion` is the
 * one place the report of it arrives — for the caller that starts the reset and
 * for every caller that joins it.
 */
type McpServerHardReset = {
  mcpServerId: string;
  /** `namespace/name` of the Deployment being destroyed and rebuilt. */
  physicalDeployment: string;
  /** Every install whose derived runtime state this reset erases. */
  resetServerIds: string[];
  completion: Promise<McpServerHardResetResult>;
  /** Only the initiating request records pending/final installation statuses. */
  reportsOutcome: boolean;
  /** Current durable compare-and-set identity for status recovery. */
  getStatusMarker: () => string;
  /** Allow destructive work after pending installation statuses are recorded. */
  acknowledgePending: (error?: unknown) => void;
  /** Fence status writes against a newer reset taking over the same lease. */
  runFencedStatusWrite: ClusterLeaseGuard["runFencedMutation"];
  /** Release the reset lease after the initiating request records its result. */
  acknowledgeReporting: () => void;
};

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/**
 * Re-exported so demand-lane callers (mcp-client) keep importing the whole
 * runtime surface from one place — these belong with the hibernation lifecycle
 * that raises and bounds them.
 * @public — used by demand-lane callers (mcp-client) that wake servers on use
 */
export {
  McpServerWakeError,
  McpServerWakePendingError,
  wakeResponseBudgetMs,
  withDeadline,
};
// SPDX-SnippetEnd

/**
 * Another replica holds the cluster-wide lease for this physical deployment's
 * hard reset. Not a failure: the reset IS running, on a process that is not
 * this one, and its outcome lands on the install statuses like any reset that
 * outlives its request. Routes translate this into their "in-progress" shape.
 */
export class McpServerHardResetHeldElsewhereError extends Error {
  constructor(
    readonly physicalDeployment: string,
    readonly resetServerIds: string[],
  ) {
    super(
      `A hard reset of deployment ${physicalDeployment} is already running on another replica; its outcome will land on the install statuses.`,
    );
    this.name = "McpServerHardResetHeldElsewhereError";
  }
}

/**
 * Manages local MCP servers: which should run, with what secrets, and when
 * they restart. Where they run is the backend's.
 * @public — exported for testability
 */
export class McpServerRuntimeManager {
  private credentialRefreshTimer?: NodeJS.Timeout;
  private credentialRefreshInFlight = false;
  private readonly backend: McpRuntimeBackend;
  private mcpServerIdToDeploymentMap: Map<string, McpWorkload> = new Map();
  private status: K8sRuntimeStatus = "not_initialized";

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // === Idle hibernation ===
  // Periodic sweep that scales idle MCP deployments to 0 replicas. Gating and
  // orchestration live in ./hibernation.ee; only the timer is here.
  private idleHibernationSweepTimer?: NodeJS.Timeout;
  // In-flight guard: a slow sweep (DB reads + K8s patches fan-out) must not
  // overlap the next tick.
  private idleHibernationSweepInFlight?: Promise<void>;
  // Single-flight wakes keyed by physical deployment (`namespace/name`), so
  // every sibling install and every concurrent caller of a shared deployment
  // awaits ONE wake instead of racing scale-up patches.
  private wakeInFlightByPhysicalKey: Map<string, Promise<void>> = new Map();
  // Physical deployments this process put to sleep and has not woken itself.
  // A deployment that comes back while it is in here was resumed by somebody
  // else, which is the only way to notice we are sharing spec.replicas with
  // another controller.
  private hibernatedByUsAtByPhysicalKey = new Map<string, number>();
  // How many times each deployment has been resumed that way. Past the limit
  // it stops being a hibernation candidate: something else owns its replica
  // count, and re-hibernating it just kills the pod again on the next tick.
  private foreignResumeCountByPhysicalKey = new Map<string, number>();
  private foreignReplicaOwners = new Set<string>();
  // Sweeps left to skip for a deployment we have just seen resumed.
  private foreignResumeCooldownTicks = new Map<string, number>();
  // SPDX-SnippetEnd
  // Single-flight hard resets, keyed the same way: the teardown destroys the
  // pod every sibling install shares, so a second concurrent reset must join
  // the first rather than delete what the first one is recreating. Membership
  // is also what hides a deployment from the idle sweeper for the duration.
  private hardResetInFlightByPhysicalKey = new Map<
    string,
    McpServerHardResetInFlight
  >();
  private hardResetPhysicalKeyByServerId = new Map<string, string>();
  private hardResetStatusReconcileTimer?: NodeJS.Timeout;
  private hardResetStatusReconcileInFlight?: Promise<void>;
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // Callbacks invoked (with every sibling server id) after a successful
  // hibernate, registered by mcp-client at module setup to invalidate its
  // pooled connections — a callback registry avoids a manager→mcp-client
  // import cycle.
  private hibernationListeners = new Set<
    (mcpServerIds: string[]) => Promise<void> | void
  >();
  // SPDX-SnippetEnd

  // A change reported by the backend triggers a debounced refreshAllStates()
  // sweep, so states update when the platform changes instead of relying on a
  // fixed-interval poll.
  private watchRefreshDebounceTimer?: NodeJS.Timeout;
  private stateRefreshListeners = new Set<() => void>();
  private refreshAllStatesInFlight?: Promise<void>;
  private refreshAllStatesFollowUpRequested = false;

  /**
   * Settles once the startup adopt pass has frozen every local install's
   * `deployment_name` (rejected if the pass failed or the runtime never
   * initialized). The rename cascade awaits this before its freeze-fallback:
   * post-adopt, a still-NULL row provably has no live deployment, so
   * freezing a recomputed name there cannot orphan anything. Single-shot —
   * a failed adopt keeps renames blocked until the process restarts
   * (churn-prevention outranks availability).
   */
  readonly deploymentNamesAdopted: Promise<void>;
  private resolveDeploymentNamesAdopted!: () => void;
  private rejectDeploymentNamesAdopted!: (error: Error) => void;

  // Callbacks for initialization events
  onRuntimeStartupSuccess: () => void = () => {};
  onRuntimeStartupError: (error: Error) => void = () => {};

  constructor() {
    this.deploymentNamesAdopted = new Promise((resolve, reject) => {
      this.resolveDeploymentNamesAdopted = resolve;
      this.rejectDeploymentNamesAdopted = reject;
    });
    // A rename may never happen — don't let an un-awaited adopt failure
    // surface as an unhandled rejection.
    this.deploymentNamesAdopted.catch(() => {});

    const host: McpRuntimeBackendHost = {
      onWorkloadsChanged: () => this.scheduleWatchTriggeredRefresh(),
      removeFromPlacement: async (mcpServerId, placement) => {
        await this.removeFromPlacement(mcpServerId, placement);
      },
    };
    this.backend = config.orchestrator.dockerEnabled
      ? new DockerRuntimeBackend(host)
      : new KubernetesRuntimeBackend(host);
    if (this.backend.load() === "failed") this.markBackendUnavailable();
  }

  /**
   * Whether local MCP servers can run here: the backend's configuration loaded
   * and the runtime hasn't been stopped
   */
  get isEnabled(): boolean {
    return this.status !== "error" && this.status !== "stopped";
  }

  /**
   * The platform's own service account, Secrets, and volume claims, which MCP
   * server deployment settings may not reference. Null when the runtime is
   * off or the platform pod cannot be read.
   */
  async getPlatformCredentials(): Promise<PlatformCredentials | null> {
    return (await this.kubernetes?.getPlatformCredentials()) ?? null;
  }

  async validateNamespace(namespaceName: string): Promise<void> {
    // Without Kubernetes a namespace is refused by name when it is saved.
    await this.kubernetes?.validateNamespace(namespaceName);
  }

  /** Archestra-managed registry secrets the caller may reuse. */
  async listDockerRegistrySecrets(
    options?: Parameters<
      KubernetesRuntimeBackend["listDockerRegistrySecrets"]
    >[0],
  ): ReturnType<KubernetesRuntimeBackend["listDockerRegistrySecrets"]> {
    return this.kubernetes?.listDockerRegistrySecrets(options) ?? [];
  }

  /**
   * Initialize the runtime and start all installed MCP servers
   */
  async start(): Promise<void> {
    if (!this.backend.isReady && this.status === "not_initialized") {
      const outcome = await this.backend.loadWhenAvailable(
        () => this.status === "stopped",
      );
      if (outcome === "failed") this.markBackendUnavailable();
      if (outcome !== "loaded") return;
    }
    if (!this.backend.isReady) {
      throw new Error(`${this.runtimeName} API client not initialized`);
    }

    try {
      this.status = "initializing";
      await this.backend.connect();

      this.status = "running";

      // Get all installed local MCP servers from database
      const installedServers = await McpServerModel.findAll(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { includeReplicas: true },
      );

      // Filter for local servers only (remote servers don't need deployments)
      const localServers: McpServer[] = [];
      const localCatalogItems: CatalogItem[] = [];
      for (const server of installedServers) {
        if (server.catalogId) {
          const catalogItem = await InternalMcpCatalogModel.findById(
            server.catalogId,
          );
          if (catalogItem?.serverType === "local") {
            localServers.push(server);
            localCatalogItems.push(catalogItem);
          }
        }
      }

      logger.debug(`Found ${localServers.length} local MCP servers to start`);

      // Freeze deployment identity BEFORE anything touches K8s: the
      // startServer loop below redeploys every install, so a pre-upgrade row
      // whose DB name diverged from its live deployment would otherwise
      // deploy under a freshly recomputed name and orphan the live one.
      // Errors are fatal by design — churn-prevention outranks runtime
      // availability.
      try {
        // Names are frozen from live Deployments. Docker finds containers by
        // label, and a name guessed there would misname a real Deployment.
        if (this.kubernetes) {
          await this.adoptDeploymentNames({ localServers, localCatalogItems });
        }
        this.resolveDeploymentNamesAdopted();
      } catch (error) {
        this.rejectDeploymentNamesAdopted(
          error instanceof Error ? error : new Error(String(error)),
        );
        throw error;
      }

      const networkPolicyResolutionCache =
        await this.buildPlacementRows(localCatalogItems);

      // Start all local servers with bounded parallelism: each startServer
      // fires a burst of K8s API calls, and reconciling every install at
      // once can trip the API server's Priority & Fairness throttling
      // (429 "Too many requests"), making healthy deployments look broken.
      const results = await mapWithConcurrency(
        localServers,
        K8S_API_FANOUT_CONCURRENCY,
        (mcpServer) =>
          this.startServer(mcpServer, undefined, undefined, {
            networkPolicyResolutionCache,
          }),
      );

      // Count successes and failures
      const failures = results.filter((result) => result.status === "rejected");
      const successes = results.filter(
        (result) => result.status === "fulfilled",
      );

      if (failures.length > 0) {
        logger.warn(
          `${failures.length} MCP server(s) failed to start, but will remain visible with error state`,
        );
        failures.forEach((failure) => {
          logger.warn(`  - ${(failure as PromiseRejectedResult).reason}`);
        });
      }

      if (successes.length > 0) {
        logger.info(`${successes.length} MCP server(s) started successfully`);
      }

      // Re-assert every server's egress policy so a restart reconciles floors for
      // already-running servers, not only newly-created ones. Without this a
      // server whose deploy path didn't (re)apply its floor stays under the
      // namespace deny-all baseline — no egress — until a manual policy change.
      await this.reconcileEgressPolicies({
        localServers,
        localCatalogItems,
        cache: networkPolicyResolutionCache,
      });

      logger.debug("MCP Server Runtime initialization complete");
      // The lite dev stack reads this line to know that e2e specs that need
      // Kubernetes can run (scripts/dev-lite.sh kubernetes_state).
      logger.info("MCP Server Runtime is running");
      this.onRuntimeStartupSuccess();

      this.backend.startMaintenance(installedServers);
      this.startCredentialRefresh();
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      this.startIdleHibernationSweeper();
      // SPDX-SnippetEnd

      // Start watch streams only after the reconcile above settles: the mass
      // startServer pass generates a storm of pod/deployment events that
      // would just trigger redundant refresh sweeps mid-startup.
      this.startWatchingWorkloads();
      this.startHardResetStatusReconciler();
    } catch (error: unknown) {
      const errorMsg = error instanceof Error ? error.message : "Unknown error";
      logger.error(`Failed to initialize MCP Server Runtime: ${errorMsg}`);
      this.status = "error";
      // Guarantee the adopt gate is always settled. A throw BEFORE the adopt
      // block (the backend's connect, findAll, the per-server catalog
      // lookup) would otherwise leave this promise
      // pending forever, and the rename route awaits it with no timeout —
      // hanging the request for the process lifetime. Safe to call
      // unconditionally: a promise ignores repeated settles, so an
      // already-resolved (adopt succeeded, a later await threw) or
      // already-rejected (constructor / adopt-block) promise is unaffected.
      this.rejectDeploymentNamesAdopted(
        error instanceof Error ? error : new Error(errorMsg),
      );
      this.onRuntimeStartupError(new Error(errorMsg));
      throw error;
    }
  }

  /**
   * Re-assert every local MCP server's egress policy (baseline + per-pod floor /
   * off / restricted), policy-only — no pod redeploy. Runs at the end of start()
   * so a restart re-applies the per-pod policy to servers that were already
   * running (or whose deploy path skipped it), instead of leaving them under the
   * namespace deny-all baseline with no floor — no egress — until a manual policy
   * change. Per-server failures are logged and skipped so one server can't abort
   * the sweep.
   */
  private async reconcileEgressPolicies(params: {
    localServers: McpServer[];
    localCatalogItems: CatalogItem[];
    cache: PlacementRows;
  }): Promise<void> {
    logger.debug(
      `Reconciling egress policies for ${params.localServers.length} MCP server(s)`,
    );

    for (let i = 0; i < params.localServers.length; i++) {
      const mcpServer = params.localServers[i];
      const catalogItem = params.localCatalogItems[i];
      try {
        const workload = await this.backend.createWorkload({
          mcpServer,
          catalogItem,
          placement: await this.backend.resolvePlacement(
            catalogItem,
            params.cache,
          ),
          known: params.cache,
          effectiveNetworkPolicy: null,
        });
        await McpDeploymentLeaseModel.withLeaseWhenAvailable(
          {
            scope: MCP_DEPLOYMENT_TRANSITION_LEASE_SCOPE,
            key: this.backend.physicalKey(workload),
            timeoutMs: MCP_DEPLOYMENT_TRANSITION_DEADLINE_MS,
          },
          async (lease) => {
            await lease.assertOwned();
            workload.setEffectiveNetworkPolicy(
              await this.resolveNetworkPolicyForDeployment({
                mcpServer,
                catalogItem,
              }),
            );
            await lease.assertOwned();
            await this.backend.applyNetworkPolicy(workload, lease);
          },
        );
      } catch (err) {
        logger.warn(
          { err, mcpServerId: mcpServer.id },
          "Failed to reconcile egress policy for MCP server on startup",
        );
      }
    }
  }

  private async resolveNetworkPolicyForDeployment(params: {
    mcpServer: McpServer;
    catalogItem:
      | Awaited<ReturnType<typeof InternalMcpCatalogModel.findById>>
      | null
      | undefined;
    cache?: PlacementRows;
  }): Promise<EffectiveNetworkPolicy> {
    const environment =
      params.catalogItem?.environmentId && params.cache
        ? params.cache.environmentsById.get(params.catalogItem.environmentId)
        : params.catalogItem?.environmentId
          ? await EnvironmentModel.findById(params.catalogItem.environmentId)
          : null;
    const organizationId =
      params.catalogItem?.organizationId ?? environment?.organizationId ?? null;

    const organization = organizationId
      ? params.cache
        ? params.cache.organizationsById.get(organizationId)
        : await OrganizationModel.getById(organizationId)
      : await OrganizationModel.getFirst();

    if (!organization) return { source: "built_in", policy: null };

    return resolveEffectiveNetworkPolicy({
      organizationId: organization.id,
      environmentId: params.catalogItem?.environmentId,
      environmentNetworkPolicy: environment?.networkPolicy,
      defaultNetworkPolicy: organization?.defaultNetworkPolicy,
    });
  }

  private async buildPlacementRows(
    catalogItems: CatalogItem[],
  ): Promise<PlacementRows> {
    const environmentIds = uniqueStrings(
      catalogItems
        .map((catalogItem) => catalogItem?.environmentId)
        .filter((id): id is string => Boolean(id)),
    );
    const environments = await Promise.all(
      environmentIds.map((id) => EnvironmentModel.findById(id)),
    );
    const environmentsById: PlacementRows["environmentsById"] = new Map();
    for (const environment of environments) {
      if (environment) environmentsById.set(environment.id, environment);
    }

    const organizationIds = uniqueStrings([
      ...catalogItems
        .map((catalogItem) => catalogItem?.organizationId)
        .filter((id): id is string => Boolean(id)),
      ...environments
        .map((environment) => environment?.organizationId)
        .filter((id): id is string => Boolean(id)),
    ]);
    const organizations = await Promise.all(
      organizationIds.map((id) => OrganizationModel.getById(id)),
    );
    const organizationsById: PlacementRows["organizationsById"] = new Map();
    for (const organization of organizations) {
      if (!organization) continue;
      organizationsById.set(organization.id, organization);
    }

    return {
      environmentsById,
      organizationsById,
    };
  }

  /**
   * Start a single MCP server deployment
   */
  async startServer(
    mcpServer: McpServer,
    userConfigValues?: Record<string, string>,
    environmentValues?: Record<string, string>,
    options?: {
      networkPolicyResolutionCache?: PlacementRows;
      /** Pull the current image on this rollout (refresh-image flow). */
      freshImagePull?: boolean;
      /** Existing transition owner for restart/reset/reinstall call chains. */
      transitionLease?: ClusterLeaseGuard;
      /** Reuse the successful renewal preflight after tearing down the old process. */
      resolvedCredentials?: Awaited<ReturnType<typeof resolveMcpCredentials>>;
    },
  ): Promise<void> {
    await this.backend.waitUntilReady();
    if (
      mcpServer.catalogId === PLAYWRIGHT_MCP_CATALOG_ID &&
      !(await PlaywrightRuntimeModel.isEnabled())
    ) {
      throw new Error("The built-in browser MCP is disabled");
    }
    if (!this.backend.isReady) {
      throw new Error(`${this.runtimeName} API client not initialized`);
    }

    const { id, name } = mcpServer;
    logger.debug(`Starting MCP server deployment: id="${id}", name="${name}"`);

    try {
      // Fetch catalog item (needed for conditional env var logic).
      let catalogItem = null;
      if (mcpServer.catalogId) {
        catalogItem = await InternalMcpCatalogModel.findById(
          mcpServer.catalogId,
        );
      }

      // If environmentValues not provided but server has a secretId,
      // fetch the secret values to use as environmentValues.
      // This is critical for restarts where env values need to be preserved
      // to ensure the pod spec includes the secretKeyRef for prompted env vars.
      let effectiveEnvironmentValues = environmentValues;
      let secretData: Record<string, string> | undefined;

      if (mcpServer.secretId) {
        const secret = await secretManager().getSecret(mcpServer.secretId);

        if (secret?.secret && typeof secret.secret === "object") {
          // Filter to keys this server needs
          const expectedKeys = new Set(
            (catalogItem?.localConfig?.environment ?? [])
              .filter((e) => e.type === "secret")
              .map((e) => e.key),
          );

          secretData = {};
          for (const [key, value] of Object.entries(secret.secret)) {
            if (!expectedKeys.size || expectedKeys.has(key)) {
              secretData[key] = String(value);
            }
          }

          // Use secret data as environmentValues if not explicitly provided
          // This ensures createContainerEnvFromConfig() knows to add secretKeyRef
          if (!effectiveEnvironmentValues) {
            effectiveEnvironmentValues = secretData;
            logger.info(
              {
                mcpServerId: id,
                secretId: mcpServer.secretId,
                keys: Object.keys(secretData),
              },
              "Using secret values as environment values for deployment",
            );
          }
        }
      }

      // Non-prompted secrets are managed at the catalog level, not per-server.
      // When an admin edits a secret value in the catalog form, that new value
      // must propagate to all installed servers on restart.
      if (catalogItem?.localConfig?.environment) {
        for (const envDef of catalogItem.localConfig.environment) {
          if (
            envDef.type === "secret" &&
            !envDef.promptOnInstallation &&
            envDef.value
          ) {
            if (!secretData) {
              secretData = {};
            }
            secretData[envDef.key] = envDef.value;

            if (!effectiveEnvironmentValues) {
              effectiveEnvironmentValues = {};
            }
            effectiveEnvironmentValues[envDef.key] = envDef.value;
          }
        }
      }

      // Overlay plain (non-secret) per-install env values from
      // `mcp_server.environmentValues`. The Secret bag above covers
      // secret-typed prompted values; this covers the plain-text
      // complement so the full set of user-supplied install values is
      // applied on every (re)deploy.
      if (mcpServer.environmentValues) {
        for (const [key, value] of Object.entries(
          mcpServer.environmentValues,
        )) {
          if (value != null) {
            if (!effectiveEnvironmentValues) {
              effectiveEnvironmentValues = {};
            }
            effectiveEnvironmentValues[key] = String(value);
          }
        }
      }

      const credentialBindings = (
        catalogItem?.localConfig?.environment ?? []
      ).filter((entry) => entry.credentialId);
      let credentialExpiresAt: number | null = null;
      let egress: McpServerEgress | null = null;
      if (credentialBindings.length) {
        // Bound values come only from the selected credential owner, including
        // when an optional connection is missing. Discard inline/stale values.
        secretData = { ...secretData };
        effectiveEnvironmentValues = { ...effectiveEnvironmentValues };
        for (const binding of credentialBindings) {
          delete secretData[binding.key];
          delete effectiveEnvironmentValues[binding.key];
        }
        const organizationId =
          catalogItem?.organizationId ??
          (await OrganizationModel.getFirst())?.id;
        if (!organizationId)
          throw new Error("Credential organization is unavailable");
        const resolvedCredentials =
          options?.resolvedCredentials ??
          (await resolveMcpCredentials({
            organizationId,
            userId: mcpServer.ownerId,
            installationScope: mcpServer.scope,
            environment: credentialBindings,
          }));
        const { credentials, egressBundle } = holdCredentialsInSidecar(
          // One pod serves every install of a multitenant catalog.
          catalogItem?.multitenant && mcpServer.catalogId
            ? mcpServer.catalogId
            : mcpServer.id,
          resolvedCredentials,
        );
        if (egressBundle)
          egress = {
            image: resolveAgentRunEgress().image,
            bundle: egressBundle,
          };
        credentialExpiresAt = resolvedCredentials.expiresAt;
        secretData = { ...secretData, ...credentials };
        effectiveEnvironmentValues = {
          ...effectiveEnvironmentValues,
          ...credentials,
        };
      }

      const workload = await this.backend.createWorkload({
        mcpServer,
        catalogItem,
        placement: await this.backend.resolvePlacement(
          catalogItem,
          options?.networkPolicyResolutionCache,
        ),
        known: options?.networkPolicyResolutionCache,
        userConfigValues,
        environmentValues: effectiveEnvironmentValues,
        credentialExpiresAt,
        egress,
        effectiveNetworkPolicy: null,
      });
      this.backend.watch(workload);

      if (options?.freshImagePull) {
        workload.requestFreshImagePull();
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        this.kubernetes?.noteImageRefreshed(
          catalogItem?.localConfig?.dockerImage,
        );
        // SPDX-SnippetEnd
      }

      // Register the deployment BEFORE starting it
      this.mcpServerIdToDeploymentMap.set(id, workload);
      logger.debug(`Registered MCP server deployment ${id} in map`);

      const registryPasswords = await loadRegistryPasswords(catalogItem);

      const start = async (
        lease: ClusterLeaseGuard,
      ): Promise<StartedWorkload> => {
        // Recheck inside the physical deployment lease. Disable cleanup takes
        // the same lease, so an in-flight start always precedes its teardown.
        if (
          catalogItem &&
          PlaywrightRuntimeModel.isManagedCatalogConfig(catalogItem) &&
          !(await PlaywrightRuntimeModel.isEnabled())
        ) {
          throw new Error("The built-in browser MCP is disabled");
        }
        await lease.assertOwned();
        // Resolve after lease acquisition. A policy fetched while waiting can
        // be older than a concurrent settings change and must never overwrite
        // that newer restrictive policy once this holder finally runs.
        workload.setEffectiveNetworkPolicy(
          await this.resolveNetworkPolicyForDeployment({
            mcpServer,
            catalogItem,
          }),
        );
        await lease.assertOwned();
        const started = await this.backend.startWorkload(workload, {
          secretData,
          registryPasswords,
          catalogItem,
          lease,
        });
        await lease.assertOwned();
        return started;
      };
      if (options?.transitionLease) {
        // The caller holds the lease until the server runs, so nobody else
        // could finish this start later.
        const lease = options.transitionLease;
        const { waitingFor } = await start(lease);
        if (waitingFor) await startAfter(waitingFor, () => start(lease));
      } else {
        const startWithLease = (isWanted = async () => true) =>
          McpDeploymentLeaseModel.withLeaseWhenAvailable(
            {
              scope: MCP_DEPLOYMENT_TRANSITION_LEASE_SCOPE,
              key: this.backend.physicalKey(workload),
              timeoutMs: MCP_DEPLOYMENT_TRANSITION_DEADLINE_MS,
            },
            async (lease): Promise<StartedWorkload> =>
              (await isWanted()) ? start(lease) : {},
          );
        const { waitingFor } = await startWithLease();
        if (waitingFor) {
          this.finishStartLater({
            mcpServerId: id,
            workload,
            waitingFor,
            start: startWithLease,
          });
        }
      }
      logger.debug(
        `Successfully started MCP server deployment ${id} (${name})`,
      );

      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      // A just-(re)created deployment gets a full idle window. Its persisted
      // last_used_at can be arbitrarily stale (live-reproduced: a reinstalled
      // deployment was hibernated ~10 s after creation). One stamp covers
      // every sibling sharing the physical deployment: the idle checks take
      // the MAXIMUM last-used across the group, so raising one raises all —
      // and resolving the sibling list here cost a query per install on every
      // startup.
      await mcpActiveUseTracker.stampIfEnabled(id);

      // An install, a restart, or a refresh-image rollout can change which
      // images the fleet runs. Debounced and never awaited.
      this.kubernetes?.noteImagesChanged();
      // SPDX-SnippetEnd
    } catch (error) {
      logger.error(
        { err: error },
        `Failed to start MCP server deployment ${id} (${name}):`,
      );
      // Keep the deployment in the map even if it failed to start
      // This ensures it appears in status updates with error state
      logger.warn(
        `MCP server deployment ${id} failed to start but remains registered for error display`,
      );
      throw error;
    }
  }

  /**
   * Stop a single MCP server deployment
   */
  async stopServer(
    mcpServerId: string,
    options?: { strictCleanup?: boolean; requirePlaywrightDisabled?: boolean },
  ): Promise<void> {
    // Try to get from memory first, or lazy-load from database
    const workload = await this.getOrLoadDeployment(mcpServerId);

    if (!workload) {
      if (options?.strictCleanup)
        throw new Error(
          `Cannot verify browser runtime teardown: ${this.runtimeName} deployment is unavailable`,
        );
      return;
    }
    const physicalKey = this.backend.physicalKey(workload);

    await McpDeploymentLeaseModel.withLeaseWhenAvailable(
      {
        scope: MCP_DEPLOYMENT_TRANSITION_LEASE_SCOPE,
        key: physicalKey,
        timeoutMs: MCP_DEPLOYMENT_TRANSITION_DEADLINE_MS,
      },
      async (lease) => {
        // A stale disable worker must not tear down a newly enabled runtime.
        // Recheck after taking the same physical lease used by startServer.
        if (
          options?.requirePlaywrightDisabled &&
          (await PlaywrightRuntimeModel.isEnabled())
        ) {
          throw new Error(
            "Browser policy changed during cleanup; retry reconciliation",
          );
        }
        // Multi-tenant catalogs share one K8s deployment across all callers.
        // Only the last caller out should delete shared resources.
        const sharedWithOthers =
          await McpServerRuntimeManager.isSharedMultitenantDeployment(
            mcpServerId,
          );

        if (!sharedWithOthers) {
          await workload.removeDeployment({
            runFencedMutation: lease.runFencedMutation,
            uidPrecondition: true,
          });
        } else {
          logger.info(
            { mcpServerId },
            "Skipping K8s deployment teardown: multi-tenant catalog still has other callers",
          );
        }

        this.mcpServerIdToDeploymentMap.delete(mcpServerId);
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        await this.notifyHibernationListeners([mcpServerId]);
        // SPDX-SnippetEnd
      },
    );
  }

  /**
   * Returns true when the given mcp_server row points at a multi-tenant
   * catalog that still has at least one other mcp_server row aliasing the
   * same shared K8s deployment.
   */
  private static async isSharedMultitenantDeployment(
    mcpServerId: string,
  ): Promise<boolean> {
    const mcpServer = await McpServerModel.findById(mcpServerId);
    if (!mcpServer?.catalogId) return false;

    const catalogItem = await InternalMcpCatalogModel.findById(
      mcpServer.catalogId,
    );
    if (!catalogItem?.multitenant) return false;

    const siblings = await McpServerModel.findByCatalogId(mcpServer.catalogId);
    return siblings.some((s) => s.id !== mcpServerId);
  }

  /**
   * Get a deployment by MCP server ID, loading from database if not in memory.
   * This handles the case where multiple replicas exist and the deployment was
   * created by a different replica.
   */
  async getOrLoadDeployment(
    mcpServerId: string,
    opts?: { namespaceOverride?: string },
  ): Promise<McpWorkload | undefined> {
    // An explicit namespace override (relocation teardown) bypasses the cache: a
    // cached entry can hold a stale namespace, the one value we must not trust
    // here. Build fresh, pinned to the given namespace; don't touch the cache.
    const namespaceOverride = opts?.namespaceOverride;
    if (!namespaceOverride) {
      // First check if already in memory
      const existing = this.mcpServerIdToDeploymentMap.get(mcpServerId);
      if (existing) {
        return existing;
      }
    }

    // Not in memory - try to load from database
    if (!this.backend.isReady) {
      logger.warn(
        `Cannot load deployment for ${mcpServerId}: the runtime is not ready`,
      );
      return undefined;
    }

    try {
      const mcpServer = await McpServerModel.findById(mcpServerId);
      if (!mcpServer) {
        logger.debug(`MCP server ${mcpServerId} not found in database`);
        return undefined;
      }

      // Check if it's a local server
      if (!mcpServer.catalogId) {
        logger.debug(`MCP server ${mcpServerId} has no catalog ID`);
        return undefined;
      }

      const catalogItem = await InternalMcpCatalogModel.findById(
        mcpServer.catalogId,
      );
      if (!catalogItem || catalogItem.serverType !== "local") {
        logger.debug(
          `MCP server ${mcpServerId} is not a local server or catalog not found`,
        );
        return undefined;
      }

      // Create the handle and register it. Nothing is started: the workload
      // should already exist (created by another replica).
      const workload = await this.backend.createWorkload({
        mcpServer,
        catalogItem,
        placement:
          namespaceOverride ??
          (await this.backend.resolvePlacement(catalogItem)),
        effectiveNetworkPolicy: await this.resolveNetworkPolicyForDeployment({
          mcpServer,
          catalogItem,
        }),
      });

      // Teardown path (explicit namespace): skip endpoint resolution and the
      // cache so a torn-down deployment never overwrites a live cache entry.
      if (namespaceOverride) {
        return workload;
      }

      // Resolve HTTP endpoint URL (for streamable-http servers started by another replica)
      await workload.resolveHttpEndpoint();

      // An install that began meanwhile has a handle its start depends on.
      const registered = this.mcpServerIdToDeploymentMap.get(mcpServerId);
      if (registered) return registered;
      this.mcpServerIdToDeploymentMap.set(mcpServerId, workload);
      // A lazy load is how a deployment enters THIS process (the worker never
      // runs startServer), so its namespace joins the watch set here or not at
      // all — set-guarded, and a no-op until the watchers are started.
      this.backend.watch(workload);
      logger.info(
        `Lazy-loaded MCP server deployment ${mcpServerId} into memory`,
      );

      return workload;
    } catch (error) {
      logger.error(
        { err: error, mcpServerId },
        `Failed to lazy-load MCP server deployment`,
      );
      return undefined;
    }
  }

  /**
   * Tear down a local catalog's per-install deployments in the namespace
   * resolved from the SUPPLIED catalog snapshot, bypassing the in-memory cache.
   *
   * During an environment reassignment, call this with the pre-update catalog
   * item (which still holds the old environment) BEFORE recreating the
   * deployment in the new namespace. Deriving the namespace from the snapshot —
   * not the live row or a cached deployment — is what makes the teardown correct
   * on a cache-cold or cache-stale replica, which would otherwise re-resolve the
   * new namespace and orphan the old-namespace pod.
   * @public — invoked from the internal-mcp-catalog PUT route
   */
  async tearDownOldNamespaceDeployments(
    catalogSnapshot: CatalogItem | undefined,
  ): Promise<void> {
    if (!this.isEnabled || !catalogSnapshot) {
      return;
    }
    const placement = await this.backend.resolvePlacement(catalogSnapshot);
    const installs = await McpServerModel.findByCatalogId(catalogSnapshot.id);
    await Promise.all(
      installs.map(async (mcpServer) => {
        const removed = await this.removeFromPlacement(mcpServer.id, placement);
        // A cached entry is the only handle left on the old workload.
        if (!removed) return;
        // Drop any cached entry so the recreate path rebuilds against the new
        // namespace instead of returning this torn-down, old-namespace object.
        this.mcpServerIdToDeploymentMap.delete(mcpServer.id);
      }),
    );
  }

  /**
   * Remove an MCP server deployment completely
   */
  async removeMcpServer(
    mcpServerId: string,
    options?: { strictCleanup?: boolean; requirePlaywrightDisabled?: boolean },
  ): Promise<void> {
    logger.info(`Removing MCP server deployment for: ${mcpServerId}`);

    try {
      if (options) await this.stopServer(mcpServerId, options);
      else await this.stopServer(mcpServerId);
      logger.info(`Successfully removed MCP server deployment ${mcpServerId}`);
    } catch (error) {
      logger.error(
        { err: error },
        `Failed to remove MCP server deployment ${mcpServerId}:`,
      );
      throw error;
    } finally {
      this.mcpServerIdToDeploymentMap.delete(mcpServerId);
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      // Drop demand-tracking state so an uninstalled server's watermark can't
      // keep a reinstalled successor's sibling group looking active.
      mcpActiveUseTracker.remove(mcpServerId);
      // The uninstalled server may have been the last user of its image.
      this.kubernetes?.noteImagesChanged();
      // SPDX-SnippetEnd
    }
  }

  /**
   * Reinstall the shared K8s Deployment for a multi-tenant local catalog.
   *
   * Per-install `restartServer` is a no-op when siblings exist (the sibling
   * guard in `stopServer` preserves the shared pod). This method is the
   * catalog-level equivalent: it explicitly tears down and recreates the
   * shared Deployment so catalog-scope spec edits (image, command, args,
   * transport) actually roll out. Uses the same delete + create primitive
   * single-tenant Reinstall uses; the sibling guard is intentionally
   * bypassed because this is a catalog-level action, not a per-tenant one.
   *
   * Tool re-sync is the caller's responsibility (the endpoint runs it for
   * every install attached to the catalog after the pod is Ready).
   */
  async reinstallSharedDeployment(
    catalogId: string,
    options?: {
      freshImagePull?: boolean;
      awaitDeletion?: boolean;
      /**
       * Wait for the recreated deployment to actually serve before returning.
       * On by default. A caller that confirms readiness itself turns it off, so
       * one rebuild is never budgeted for two consecutive ready-waits.
       */
      awaitReady?: boolean;
      /** Existing transition owner, used only by the hard-reset rebuild. */
      transitionLease?: ClusterLeaseGuard;
      /** Reuse the successful renewal preflight after tearing down the old process. */
      resolvedCredentials?: Awaited<ReturnType<typeof resolveMcpCredentials>>;
    },
  ): Promise<void> {
    await this.reinstallOneSharedDeployment(catalogId, options);
    // The server's environment variants run the same configuration in the
    // environments it is shared with: a catalog-level rollout covers them. A
    // hard reset (which passes its lease) rebuilds only the deployment it holds.
    if (options?.transitionLease) return;
    const variants =
      await McpSharedEnvironmentReplicaModel.findVariants(catalogId);
    for (const variant of variants) {
      if ((await McpServerModel.findByCatalogId(variant.id)).length === 0)
        continue;
      try {
        await this.reinstallOneSharedDeployment(variant.id, {
          freshImagePull: options?.freshImagePull,
          awaitDeletion: options?.awaitDeletion,
          awaitReady: options?.awaitReady,
        });
      } catch (error) {
        logger.error(
          { err: error, catalogId, variantCatalogId: variant.id },
          "Failed to reinstall an environment variant of a shared deployment",
        );
      }
    }
  }

  private async reinstallOneSharedDeployment(
    catalogId: string,
    options?: {
      freshImagePull?: boolean;
      awaitDeletion?: boolean;
      /**
       * Wait for the recreated deployment to actually serve before returning.
       * On by default. A caller that confirms readiness itself turns it off, so
       * one rebuild is never budgeted for two consecutive ready-waits.
       */
      awaitReady?: boolean;
      /** Existing transition owner, used only by the hard-reset rebuild. */
      transitionLease?: ClusterLeaseGuard;
      /** Reuse the successful renewal preflight after tearing down the old process. */
      resolvedCredentials?: Awaited<ReturnType<typeof resolveMcpCredentials>>;
    },
  ): Promise<void> {
    logger.info(`Reinstalling shared deployment for catalog: ${catalogId}`);

    const installs = await McpServerModel.findByCatalogId(catalogId);
    if (installs.length === 0) {
      logger.info(
        { catalogId },
        "No installs attached to catalog; nothing to reinstall",
      );
      return;
    }

    // Pick any install as the representative — they all alias the same
    // shared Deployment.
    const representative = installs[0];
    const workload = await this.getOrLoadDeployment(representative.id);
    if (!workload) {
      throw new Error(
        `Shared catalog ${catalogId} has no ${this.runtimeName} deployment to reinstall`,
      );
    }

    await this.prepareImage({
      mcpServer: representative,
      workload,
      fresh: options?.freshImagePull,
      lease: options?.transitionLease,
    });

    const reinstall = async (lease: ClusterLeaseGuard) => {
      await lease.assertOwned();

      // Stale HTTP MCP sessions for ALL installs become invalid once the
      // pod is recreated.
      for (const install of installs) {
        await McpHttpSessionModel.deleteByMcpServerId(install.id);
      }

      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      await this.notifyHibernationListeners(installs.map(({ id }) => id));
      // SPDX-SnippetEnd

      // Unconditional teardown — explicitly bypasses the per-install sibling
      // guard. Declarative Service/Secret/policy objects remain and are
      // reconciled by startServer; only the Deployment needs replacement.
      await workload.stopDeployment({
        uidPrecondition: true,
        awaitDeletion: options?.awaitDeletion,
        assertOwned: () => lease.assertOwned(),
        runFencedMutation: (mutation) => lease.runFencedMutation(mutation),
      });

      // Clear every sibling's in-memory entry — the K8s objects are gone.
      for (const install of installs) {
        this.mcpServerIdToDeploymentMap.delete(install.id);
      }

      // Match single-tenant restart cadence: brief pause before recreate.
      await new Promise((resolve) => setTimeout(resolve, 2000));
      await lease.assertOwned();

      await this.startServer(representative, undefined, undefined, {
        freshImagePull: options?.freshImagePull,
        transitionLease: lease,
        resolvedCredentials: options?.resolvedCredentials,
      });

      if (options?.awaitReady !== false) {
        const newDeployment = await this.getOrLoadDeployment(representative.id);
        if (newDeployment) {
          await newDeployment.waitForDeploymentReady(60, 2000);
        }
      }
      await lease.assertOwned();

      // Status feeds read the in-memory map without lazy-loading installs.
      // Restore each sibling's own object: they share a physical Deployment,
      // but still carry distinct install identity and connection context.
      for (const install of installs) {
        if (install.id !== representative.id) {
          await this.getOrLoadDeployment(install.id);
        }
      }

      logger.info(
        { catalogId, representativeId: representative.id },
        "Shared deployment reinstalled successfully",
      );
    };

    if (options?.transitionLease) {
      await reinstall(options.transitionLease);
      return;
    }
    await McpDeploymentLeaseModel.withLeaseWhenAvailable(
      {
        scope: MCP_DEPLOYMENT_TRANSITION_LEASE_SCOPE,
        key: this.backend.physicalKey(workload),
        timeoutMs: MCP_DEPLOYMENT_TRANSITION_DEADLINE_MS,
      },
      reinstall,
    );
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  /** Stop admitting new demand while a renewable process is draining. */
  async withFreshCredentials<T>(
    mcpServerId: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const deployment = this.kubernetesDeployment(
      await this.getOrLoadDeployment(mcpServerId),
    );
    if (
      !deployment?.hasCredentialBindings ||
      !(await deployment.usesRenewableCredentials())
    ) {
      return mcpActiveUseTracker.trackActiveUse(mcpServerId, async () => {
        await this.ensureAwake(mcpServerId);
        return run();
      });
    }
    // Renew sleeping processes before wake-demand stamping grants fresh idle credit.
    await this.refreshServerCredentials(mcpServerId, true);
    await this.ensureAwake(mcpServerId);
    // A sleeping deployment may have resumed with its old startup environment.
    await this.refreshServerCredentials(mcpServerId);
    return mcpActiveUseTracker.trackCredentialUse(mcpServerId, async () => {
      await this.ensureAwake(mcpServerId);
      return run();
    });
  }

  // SPDX-SnippetEnd

  /**
   * Restart a single MCP server deployment
   */
  async restartServer(
    mcpServerId: string,
    options?: { freshImagePull?: boolean },
  ): Promise<void> {
    await this.restartOneServer(mcpServerId, options);
    // An install's environment replicas run its configuration and credentials
    // in the environments its server is shared with, so they restart with it.
    // A replica that fails to come back is recorded on the replica; the
    // install itself restarted.
    const replicas =
      await McpSharedEnvironmentReplicaModel.findReplicasOf(mcpServerId);
    for (const replica of replicas) {
      try {
        await this.restartOneServer(replica.id, options);
        await McpServerModel.updateInstallationStatuses({
          ids: [replica.id],
          status: "success",
          error: null,
        });
      } catch (error) {
        await McpServerModel.updateInstallationStatuses({
          ids: [replica.id],
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private async restartOneServer(
    mcpServerId: string,
    options?: { freshImagePull?: boolean },
  ): Promise<void> {
    logger.info(`Restarting MCP server deployment: ${mcpServerId}`);

    try {
      // Get the MCP server from database
      const mcpServer = await McpServerModel.findById(mcpServerId);

      if (!mcpServer) {
        throw new Error(`MCP server with id ${mcpServerId} not found`);
      }

      // Multi-tenant catalogs share one K8s deployment across all installs.
      // A per-install restart has nothing to actually restart here: the
      // sibling guard in `stopServer` correctly preserves the shared pod,
      // but `startServer` would then try to create the deployment/service
      // again and get a 409 from K8s ("already exists"), surfacing as a
      // bogus "Installation failed" on the install row even though the
      // pod is healthy.
      //
      // For multi-tenant catalogs the authorized path to recreate the
      // shared pod is `reinstallSharedDeployment` (catalog-level, invoked
      // by POST /api/internal_mcp_catalog/:id/reinstall). It bypasses the
      // sibling guard and tears down + recreates the pod for everyone in
      // one shot. Per-install reinstall on a multi-tenant catalog is a
      // bookkeeping operation (persist new prompted secrets + tool resync
      // against the existing pod) and must not touch K8s state.
      // TODO: ideally it all should live in a single method, and not be split
      const isShared =
        await McpServerRuntimeManager.isSharedMultitenantDeployment(
          mcpServerId,
        );
      if (isShared) {
        await this.getOrLoadDeployment(mcpServerId);
        logger.info(
          { mcpServerId },
          "Skipping K8s deployment restart: multi-tenant catalog has other callers; use reinstallSharedDeployment for catalog-level rollouts",
        );
        return;
      }

      const workload = await this.getOrLoadDeployment(mcpServerId);
      if (!workload) {
        throw new Error(
          `MCP server ${mcpServerId} has no ${this.runtimeName} deployment to restart`,
        );
      }
      await this.prepareImage({
        mcpServer,
        workload,
        fresh: options?.freshImagePull,
      });
      await McpDeploymentLeaseModel.withLeaseWhenAvailable(
        {
          scope: MCP_DEPLOYMENT_TRANSITION_LEASE_SCOPE,
          key: this.backend.physicalKey(workload),
          timeoutMs: MCP_DEPLOYMENT_TRANSITION_DEADLINE_MS,
        },
        async (lease) => {
          // Existing HTTP sessions and pooled clients address the old pod.
          await McpHttpSessionModel.deleteByMcpServerId(mcpServerId);
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          await this.notifyHibernationListeners([mcpServerId]);
          // SPDX-SnippetEnd
          await lease.runFencedMutation(() =>
            workload.stopDeployment({ uidPrecondition: true }),
          );
          this.mcpServerIdToDeploymentMap.delete(mcpServerId);

          await new Promise((resolve) => setTimeout(resolve, 2000));
          await lease.assertOwned();
          await this.startServer(mcpServer, undefined, undefined, {
            freshImagePull: options?.freshImagePull,
            transitionLease: lease,
          });
          await lease.assertOwned();
        },
      );

      logger.info(
        `MCP server deployment ${mcpServerId} restarted successfully`,
      );
    } catch (error) {
      logger.error(
        { err: error },
        `Failed to restart MCP server deployment ${mcpServerId}:`,
      );
      throw error;
    }
  }

  /**
   * Return a wedged MCP server to a clean slate: destroy its physical
   * deployment, erase every piece of derived state this runtime holds for it,
   * and rebuild it from current configuration with a fresh image pull.
   *
   * The recovery path of last resort, for the deployment no ordinary lifecycle
   * action can move — a finalizer that never fires, a container that ignores
   * SIGTERM, a cached image that is itself the fault. Its whole purpose is that
   * an administrator can perform it without a cluster administrator, a database
   * session, or an engineer, so it escalates (force-kill) rather than give up,
   * and it always ends by redeploying.
   *
   * Only DERIVED state is erased. Stored configuration is not state: an
   * install's `hibernation_mode` is a choice an administrator made, and a
   * recovery action is not entitled to revert it.
   *
   * Single-flighted per PHYSICAL deployment — a multitenant catalog's installs
   * all alias one pod, so concurrent resets share one teardown.
   *
   * Returns once the reset is under way and its target is known; the report of
   * what it did arrives on {@link McpServerHardReset.completion}, which outlives
   * whatever request asked for the reset.
   */
  async hardResetDeployment(mcpServerId: string): Promise<McpServerHardReset> {
    if (!this.isEnabled) {
      throw new Error(
        `${this.runtimeName} runtime is not available; cannot hard-reset a deployment`,
      );
    }

    const joinedPhysicalKey =
      this.hardResetPhysicalKeyByServerId.get(mcpServerId);
    const joinedInFlight = joinedPhysicalKey
      ? this.hardResetInFlightByPhysicalKey.get(joinedPhysicalKey)
      : undefined;
    if (joinedPhysicalKey && joinedInFlight) {
      const started = await joinedInFlight.started;
      return {
        mcpServerId,
        physicalDeployment: joinedPhysicalKey,
        resetServerIds: started.resetServerIds,
        reportsOutcome: false,
        getStatusMarker: started.getStatusMarker,
        acknowledgePending: joinedInFlight.acknowledgePending,
        runFencedStatusWrite: joinedInFlight.runFencedStatusWrite,
        acknowledgeReporting: joinedInFlight.acknowledgeReporting,
        completion: joinedInFlight.completion.then((outcome) => ({
          ...outcome,
          mcpServerId,
        })),
      };
    }
    if (joinedPhysicalKey) {
      this.hardResetPhysicalKeyByServerId.delete(mcpServerId);
    }

    const mcpServer = await McpServerModel.findById(mcpServerId);
    if (!mcpServer) {
      throw new Error(`MCP server with id ${mcpServerId} not found`);
    }

    const deployment = await this.getOrLoadDeployment(mcpServerId);
    if (!deployment) {
      throw new Error(
        `MCP server ${mcpServerId} has no ${this.runtimeName} deployment to reset`,
      );
    }

    const physicalKey = this.backend.physicalKey(deployment);
    let inFlight = this.hardResetInFlightByPhysicalKey.get(physicalKey);
    const reportsOutcome = !inFlight;
    if (!inFlight) {
      let resolveStarted!: (started: McpServerHardResetStart) => void;
      let rejectStarted!: (error: unknown) => void;
      const started = new Promise<McpServerHardResetStart>(
        (resolve, reject) => {
          resolveStarted = resolve;
          rejectStarted = reject;
        },
      );
      let statusWriteFence: ClusterLeaseGuard["runFencedMutation"] | undefined;
      let currentStatusMarker: string | undefined;
      const getStatusMarker = () => {
        if (!currentStatusMarker) {
          throw new Error("Hard reset status marker was not initialized");
        }
        return currentStatusMarker;
      };
      const runFencedStatusWrite: ClusterLeaseGuard["runFencedMutation"] =
        async (fn) => {
          await started;
          if (!statusWriteFence) {
            throw new Error("Hard reset status fence was not initialized");
          }
          return statusWriteFence(fn);
        };
      let resolveCompletion!: (result: McpServerHardResetResult) => void;
      let rejectCompletion!: (error: unknown) => void;
      const completion = new Promise<McpServerHardResetResult>(
        (resolve, reject) => {
          resolveCompletion = resolve;
          rejectCompletion = reject;
        },
      );
      let releasePending!: () => void;
      let rejectPending!: (error: unknown) => void;
      const pendingAcknowledged = new Promise<void>((resolve, reject) => {
        releasePending = resolve;
        rejectPending = reject;
      });
      let pendingWasAcknowledged = false;
      const acknowledgePending = (error?: unknown) => {
        if (pendingWasAcknowledged) return;
        pendingWasAcknowledged = true;
        if (error === undefined) releasePending();
        else rejectPending(error);
      };
      let releaseReporting!: () => void;
      const reportingFinished = new Promise<void>((resolve) => {
        releaseReporting = resolve;
      });
      let reportingAcknowledged = false;
      const acknowledgeReporting = () => {
        if (reportingAcknowledged) return;
        reportingAcknowledged = true;
        releaseReporting();
      };
      let startedResolved = false;
      let completionSettled = false;
      let knownResetServerIds: string[] = [];
      let entry!: McpServerHardResetInFlight;

      const leasedOperation = McpDeploymentLeaseModel.withLease(
        { scope: HARD_RESET_LEASE_SCOPE, key: physicalKey },
        async (lease) => {
          statusWriteFence = lease.runFencedMutation;
          // Resolve the blast radius only after this replica owns the hard-reset
          // lease. The same set describes pending status and the actual reset.
          const resetServerIds =
            await this.resolveSiblingServerIds(mcpServerId);

          try {
            return await McpDeploymentLeaseModel.withLeaseWhenAvailable(
              {
                scope: MCP_DEPLOYMENT_TRANSITION_LEASE_SCOPE,
                key: physicalKey,
                timeoutMs: HARD_RESET_TRANSITION_ACQUIRE_TIMEOUT_MS,
              },
              async (transitionLease) => {
                // Capture the exact deployment this reset owns only after the
                // transition lease excludes restart/wake/reinstall writers.
                // Reconciliation can then require a different UID before it
                // calls an interrupted reset successful.
                const originalInstance =
                  await this.backend.readInstance(deployment);
                const statusMarker = createHardResetStatusMarker({
                  physicalDeployment: physicalKey,
                  originalDeploymentUid: originalInstance
                    ? originalInstance.id
                    : null,
                });
                currentStatusMarker = statusMarker;
                knownResetServerIds = resetServerIds;
                for (const serverId of resetServerIds) {
                  this.hardResetPhysicalKeyByServerId.set(
                    serverId,
                    physicalKey,
                  );
                }
                startedResolved = true;
                resolveStarted({ resetServerIds, getStatusMarker });
                // No destructive write starts before the initiating request
                // has put every affected install into its in-progress state.
                await pendingAcknowledged;

                try {
                  const result = await this.runHardReset({
                    mcpServer,
                    deployment,
                    leases: [lease, transitionLease],
                    physicalKey,
                    resetServerIds,
                    getStatusMarker,
                    setStatusMarker: (marker) => {
                      currentStatusMarker = marker;
                    },
                  });
                  completionSettled = true;
                  resolveCompletion(result);
                  await reportingFinished;
                  return result;
                } catch (error) {
                  completionSettled = true;
                  rejectCompletion(error);
                  await reportingFinished;
                  throw error;
                }
              },
            );
          } catch (error) {
            if (!completionSettled) {
              completionSettled = true;
              rejectCompletion(error);
              if (startedResolved) await reportingFinished;
            }
            throw error;
          }
        },
      )
        .catch(async (error) => {
          let mapped = error;
          if (
            !startedResolved &&
            !statusWriteFence &&
            error instanceof ClusterLeaseHeldError
          ) {
            let remoteResetServerIds = [mcpServerId];
            try {
              remoteResetServerIds =
                await this.resolveSiblingServerIds(mcpServerId);
            } catch {
              // Informational only: the owning replica already has the strict
              // set and reports every status. Never turn an active reset into
              // a failed request because this observer could not resolve it.
            }
            mapped = new McpServerHardResetHeldElsewhereError(
              physicalKey,
              remoteResetServerIds,
            );
          }
          if (!startedResolved) rejectStarted(mapped);
          if (!completionSettled) rejectCompletion(mapped);
          // No reporting owner exists when startup itself failed.
          if (!startedResolved) {
            acknowledgePending();
            acknowledgeReporting();
          }
          throw mapped;
        })
        .finally(() => {
          if (this.hardResetInFlightByPhysicalKey.get(physicalKey) === entry) {
            this.hardResetInFlightByPhysicalKey.delete(physicalKey);
          }
          for (const serverId of knownResetServerIds) {
            if (
              this.hardResetPhysicalKeyByServerId.get(serverId) === physicalKey
            ) {
              this.hardResetPhysicalKeyByServerId.delete(serverId);
            }
          }
        });
      // Observe both internal promises if acquisition fails before a handle is
      // returned. The caller still receives the startup rejection below.
      leasedOperation.catch(() => {});
      completion.catch(() => {});
      entry = {
        started,
        completion,
        acknowledgePending,
        runFencedStatusWrite,
        acknowledgeReporting,
      };
      inFlight = entry;
      this.hardResetInFlightByPhysicalKey.set(physicalKey, inFlight);
    }

    const started = await inFlight.started;
    const reset = inFlight.completion;

    return {
      mcpServerId,
      physicalDeployment: physicalKey,
      resetServerIds: started.resetServerIds,
      reportsOutcome,
      getStatusMarker: started.getStatusMarker,
      acknowledgePending: inFlight.acknowledgePending,
      runFencedStatusWrite: inFlight.runFencedStatusWrite,
      acknowledgeReporting: inFlight.acknowledgeReporting,
      // A joining caller shares the teardown, not the identity of whoever
      // started it: on a multitenant catalog the in-flight reset was very
      // likely asked for by a DIFFERENT install, and handing its result back
      // verbatim would report on a server this caller never named. Everything
      // else in the result describes the one physical deployment and is true
      // for both.
      completion: reset.then((outcome) =>
        outcome.mcpServerId === mcpServerId
          ? outcome
          : { ...outcome, mcpServerId },
      ),
    };
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  /**
   * Ensure the physical deployment backing an MCP server is awake before a
   * demand-path call reaches it.
   *
   * Fast path (no K8s API call): runtime disabled, server unknown/not local, or
   * hibernation is not offered and the loaded deployment has a serving cached
   * state. While hibernation is offered, even cached "running" is validated
   * against cluster truth because another replica may have scaled it to zero.
   * Cached "waking" always takes the slow path: a wake this process did not
   * start has no in-flight promise to join and must still be resumable.
   *
   * Slow path: wait for any cluster-wide hibernation transition, then
   * single-flight per physical deployment — refresh cluster truth, scale up if
   * hibernated (or resume a half-woken deployment), wait for readiness, clear
   * the hibernation annotation, and mark every loaded sibling alias running.
   * Throws {@link McpServerWakeError} when the wait budget elapses; the wake
   * keeps progressing in the cluster and a later call resumes it.
   *
   * A hard reset owning this deployment pre-empts both paths: there is nothing
   * to wake while the Deployment is being destroyed and rebuilt.
   */
  async ensureAwake(mcpServerId: string): Promise<void> {
    if (!this.isEnabled) return;

    // A shared reset may know this sibling even when its deployment is not in
    // the runtime cache. Reject before loading it: the reset's fenced K8s write
    // can legitimately hold the lease transaction while demand arrives.
    const hardResetPhysicalKey =
      this.hardResetPhysicalKeyByServerId.get(mcpServerId);
    if (
      hardResetPhysicalKey &&
      this.hardResetInFlightByPhysicalKey.has(hardResetPhysicalKey)
    ) {
      throw new McpServerHardResetInProgressError(
        hardResetPhysicalKey.slice(hardResetPhysicalKey.indexOf("/") + 1),
      );
    }

    const loadedWorkload = this.mcpServerIdToDeploymentMap.get(mcpServerId);
    if (!this.kubernetes) {
      // Only Kubernetes puts servers to sleep.
      if (loadedWorkload) this.assertNotHardResetting(loadedWorkload);
      return;
    }

    // During a rolling config change, another replica may still be sweeping.
    // Unknown is therefore conservative: the sync accessor starts hydration,
    // and only a known-false org toggle plus local-off config (kill switch
    // set, or no enterprise licence) restores the zero-cost cache fast path.
    const loaded = this.kubernetesDeployment(loadedWorkload);
    let hibernationMayExist =
      isIdleHibernationLicensedAndOffered() ||
      Boolean(
        loaded?.hasCredentialBindings &&
        (await loaded.usesRenewableCredentials()),
      ) ||
      OrganizationModel.getMcpIdleHibernationEnabledSync() !== false;

    if (loaded) {
      this.assertNotHardResetting(loaded);
      // A wake already in flight for this physical deployment: join it even
      // though beginWake has moved the cached state past "hibernated".
      const inFlight = this.wakeInFlightByPhysicalKey.get(
        this.backend.physicalKey(loaded),
      );
      if (inFlight) return inFlight;
      const cachedState = loaded.statusSummary.state;
      // "not_created" is a cache-cold alias, not a claim about the cluster.
      // Fall through and let wakeDeployment read cluster truth — treating it
      // as awake here made a cross-replica hibernation a permanent no-op.
      //
      // "failed" is distrusted for the mirror-image reason: it is the one
      // cached state that says the deployment CANNOT serve, so short-circuiting
      // on it returned "awake" for a server whose pod is broken and left the
      // caller to discover that as a transport timeout. It is also the state a
      // wake leaves behind when it aborts, which made every later call skip the
      // wake entirely. wakeDeployment re-reads the cluster and either finds it
      // recovered or raises the deployment's own failure.
      if (
        cachedState !== "hibernated" &&
        cachedState !== "waking" &&
        cachedState !== "not_created" &&
        cachedState !== "failed"
      ) {
        // Without hibernation this remains the zero-cost hot path. Once the
        // operator offers scale-to-zero, another replica can have hibernated
        // this deployment while our watch/cache still says running; validate
        // cluster truth below before dispatch.
        if (!hibernationMayExist) return;
      }
    }

    // Cached "hibernated"/"waking"/"not_created", or state unknown (deployment
    // not loaded — e.g. hibernated by another replica): resolve the deployment
    // and share one wake per physical deployment.
    const deployment =
      loaded ??
      this.kubernetesDeployment(await this.getOrLoadDeployment(mcpServerId));
    if (!deployment) return; // remote/unknown server, or runtime can't load it
    hibernationMayExist ||=
      deployment.hasCredentialBindings &&
      (await deployment.usesRenewableCredentials());

    // Re-checked on the alias we just resolved: a reset may have started while
    // the lookup above ran, and a cache-cold caller reaches this line without
    // ever having passed the check at the top.
    this.assertNotHardResetting(deployment);

    const key = this.backend.physicalKey(deployment);
    // Explicit demand means this deployment is ours to wake again. If another
    // controller still owns replicas, repeated external resumes will prove it
    // again after the next sleep; stale process-local suppression must not
    // permanently disable hibernation after legitimate use.
    this.foreignReplicaOwners.delete(key);
    this.foreignResumeCountByPhysicalKey.delete(key);
    this.foreignResumeCooldownTicks.delete(key);
    // We are waking it, so its next "running" is ours and must not be read as
    // another controller restoring the replica count.
    this.hibernatedByUsAtByPhysicalKey.delete(key);
    let wake = this.wakeInFlightByPhysicalKey.get(key);
    if (!wake) {
      // The deadline is the self-heal catch-all: if an attempt never settles
      // (a hung Kubernetes call, an unhandled corner), every waiter is
      // released with a retryable error and the slot frees, so the next
      // demand starts a fresh attempt instead of queueing behind a wedge.
      // The abandoned attempt stays harmless: its writes are CAS-guarded.
      const wakeDeployment = (lease?: ClusterLeaseGuard) =>
        this.wakeDeployment(mcpServerId, deployment, lease);
      const deadlineAt = Date.now() + MCP_DEPLOYMENT_TRANSITION_DEADLINE_MS;
      const makeDeadlineError = () =>
        new McpServerWakeError(deployment.statusSummary.serverName, {
          detail: "the wake attempt did not settle within its deadline",
        });
      const transition = hibernationMayExist
        ? McpDeploymentLeaseModel.withLeaseWhenAvailable(
            {
              scope: MCP_DEPLOYMENT_TRANSITION_LEASE_SCOPE,
              key,
              timeoutMs: MCP_DEPLOYMENT_TRANSITION_DEADLINE_MS,
            },
            async (lease) => {
              lease.throwIfLost();
              await lease.runFencedMutation(() =>
                deployment.clearForeignReplicaOwner(),
              );
              await lease.assertOwned();
              await withDeadline(
                wakeDeployment(lease),
                Math.max(1, deadlineAt - Date.now()),
                makeDeadlineError,
              );
              await lease.assertOwned();
            },
          ).catch((error) => {
            if (error instanceof ClusterLeaseHeldError) {
              throw new McpServerWakeError(
                deployment.statusSummary.serverName,
                {
                  cause: error,
                  detail:
                    "another replica did not finish the deployment's lifecycle transition in time",
                },
              );
            }
            throw error;
          })
        : withDeadline(
            wakeDeployment(),
            MCP_DEPLOYMENT_TRANSITION_DEADLINE_MS,
            makeDeadlineError,
          );
      wake = transition.finally(() => {
        this.wakeInFlightByPhysicalKey.delete(key);
      });
      this.wakeInFlightByPhysicalKey.set(key, wake);
    }
    return wake;
  }

  /**
   * Whether this process has SEEN the deployment behind this server stop
   * serving: hibernated, or scaled back up and not ready yet. Memory-only
   * (never a K8s call); background paths use it to skip servers they must not
   * wake or connect to.
   *
   * Only states a lifecycle transition actually produces count as an answer.
   * "not_created" is not one of them — it is where every K8sDeployment starts,
   * before a cluster refresh classifies it. So an unobserved deployment is
   * reported as NOT dormant rather than guessing from absent cache state.
   *
   * Future-hibernation gates do not erase observed state. An administrator can
   * disable the feature while deployments are still asleep; passive discovery
   * must keep skipping those deployments until demand wakes them.
   */
  isDeploymentDormant(mcpServerId: string): boolean {
    if (!this.isEnabled) return false;
    const deployment = this.mcpServerIdToDeploymentMap.get(mcpServerId);
    if (!deployment) return false;
    const { state } = deployment.statusSummary;
    return state === "hibernated" || state === "waking";
  }

  /**
   * Run passive discovery only while a local deployment is confirmed serving.
   * Unlike ensureAwake this never scales a deployment up. Holding the
   * transition lease through client creation and the request prevents a sweep
   * from deleting sessions underneath a background read.
   */
  async runIfDeploymentServing<T>(
    mcpServerId: string,
    operation: () => Promise<T>,
  ): Promise<{ ran: false } | { ran: true; value: T }> {
    if (!this.isEnabled) return { ran: true, value: await operation() };
    const deployment = this.kubernetesDeployment(
      await this.getOrLoadDeployment(mcpServerId),
    );
    if (!deployment) return { ran: true, value: await operation() };

    const hibernationMayExist =
      isIdleHibernationLicensedAndOffered() ||
      (deployment.hasCredentialBindings &&
        (await deployment.usesRenewableCredentials())) ||
      OrganizationModel.getMcpIdleHibernationEnabledSync() !== false;
    if (!hibernationMayExist) {
      return { ran: true, value: await operation() };
    }

    const key = this.backend.physicalKey(deployment);
    try {
      return await McpDeploymentLeaseModel.withLease(
        { scope: MCP_DEPLOYMENT_TRANSITION_LEASE_SCOPE, key },
        async (lease) => {
          const renewal = deployment.hasCredentialBindings
            ? await deployment.getCredentialRenewal()
            : null;
          if (renewal && renewal.refreshAt <= Date.now())
            return { ran: false } as const;
          await deployment.refreshState({
            runFencedMutation: lease.runFencedMutation,
          });
          let state = deployment.statusSummary.state;
          if (state === "not_created") {
            const live = await deployment.readLiveDeployment();
            if (
              !live ||
              (live.spec?.replicas ?? 0) < 1 ||
              K8sDeployment.hasHibernationAnnotation(live)
            ) {
              return { ran: false } as const;
            }
            state = "running";
          }
          if (state !== "running") return { ran: false } as const;

          lease.throwIfLost();
          const value = await operation();
          await lease.assertOwned();
          return { ran: true, value } as const;
        },
      );
    } catch (error) {
      if (error instanceof ClusterLeaseHeldError) return { ran: false };
      throw error;
    }
  }
  // SPDX-SnippetEnd

  /**
   * Whether this install still resolves to something the runtime can build a
   * deployment object for: a live mcp_server row on a local catalog entry, with
   * the K8s clients to act on it. Callers use it to refuse a destructive action
   * BEFORE they have mutated anything of their own.
   *
   * Local configuration only — it deliberately does NOT read the cluster. A
   * missing Deployment is not a reason to refuse a hard reset; it is one of the
   * things a hard reset repairs. What it does catch is an install with nothing
   * to act on at all: a row whose catalog entry has since been pointed at a
   * remote server, or whose catalog is gone.
   * @public — the hard-reset route's precondition check
   */
  async hasResolvableDeployment(mcpServerId: string): Promise<boolean> {
    if (!this.isEnabled) return false;
    return Boolean(await this.getOrLoadDeployment(mcpServerId));
  }

  /**
   * The image an install's deployment is serving right now — see
   * {@link K8sDeployment.readRunningImage}. `null` when the runtime is off,
   * the install has no local deployment, or the pods give no settled answer.
   * Read-only: never wakes, restarts, or scales anything.
   */
  async readRunningImage(mcpServerId: string): Promise<RunningMcpImage | null> {
    if (!this.isEnabled) return null;
    const deployment = await this.getOrLoadDeployment(mcpServerId);
    return deployment ? deployment.readRunningImage() : null;
  }

  /**
   * The registry auth documents of an install's pull secrets, read from its
   * deployment's namespace — the same credentials its pods pull with.
   */
  async readImagePullSecretConfigs(params: {
    mcpServerId: string;
    secretNames: readonly string[];
  }): Promise<string[]> {
    if (!this.isEnabled || params.secretNames.length === 0) return [];
    const deployment = await this.getOrLoadDeployment(params.mcpServerId);
    return deployment
      ? deployment.readImagePullSecretConfigs(params.secretNames)
      : [];
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  /**
   * Register a callback fired (awaited) after a successful hibernate with the
   * ids of EVERY sibling install sharing the hibernated deployment. mcp-client
   * registers here at module setup to invalidate its pooled connections; the
   * registry direction avoids a manager→mcp-client import cycle.
   */
  registerHibernationListener(
    listener: (mcpServerIds: string[]) => Promise<void> | void,
  ): void {
    this.hibernationListeners.add(listener);
  }
  // SPDX-SnippetEnd

  /**
   * Check if an MCP server uses streamable HTTP transport
   */
  async usesStreamableHttp(mcpServerId: string): Promise<boolean> {
    // Try to get from memory first, or lazy-load from database
    const workload = await this.getOrLoadDeployment(mcpServerId);
    if (!workload) {
      return false;
    }
    return await workload.usesStreamableHttp();
  }

  /**
   * Get the HTTP endpoint URL for a streamable-http server
   */
  async getHttpEndpointUrl(mcpServerId: string): Promise<string | undefined> {
    // Try to get from memory first, or lazy-load from database
    const workload = await this.getOrLoadDeployment(mcpServerId);
    if (!workload) {
      return undefined;
    }
    if (!this.kubernetes && !workload.getHttpEndpointUrl()) {
      // The container could not be reached when this process first looked, or
      // another process created it since.
      await workload.resolveHttpEndpoint();
    }
    return workload.getHttpEndpointUrl();
  }

  /**
   * Get a pod-pinned HTTP endpoint URL for streamable-http servers.
   * This helps preserve MCP sessions when multiple MCP server replicas are running.
   */
  async getRunningPodHttpEndpoint(
    mcpServerId: string,
  ): Promise<{ endpointUrl: string; podName: string } | undefined> {
    const workload = await this.getOrLoadDeployment(mcpServerId);
    if (!workload) {
      return undefined;
    }
    return this.kubernetesDeployment(workload)?.getRunningPodHttpEndpoint();
  }

  /**
   * Get logs from an MCP server deployment
   */
  async getMcpServerLogs(
    mcpServerId: string,
    lines: number = 100,
  ): Promise<McpServerContainerLogs> {
    // Try to get from memory first, or lazy-load from database
    const workload = await this.getOrLoadDeployment(mcpServerId);
    if (!workload) {
      throw new Error(`MCP server not found`);
    }

    const containerName = workload.containerName;
    return {
      logs: await workload.getRecentLogs(lines),
      containerName,
      // The command for the user to manually get the logs if they'd like.
      command: this.backend.logsCommand({
        mcpServerId,
        workload,
        lines,
        follow: false,
      }),
      namespace: workload.statusSummary.namespace,
    };
  }

  /**
   * Stream logs from an MCP server deployment with follow enabled
   * @param mcpServerId - The MCP server ID
   * @param responseStream - The stream to write logs to
   * @param lines - Number of initial lines to fetch
   * @param abortSignal - Optional abort signal to cancel the stream
   */
  async streamMcpServerLogs(
    mcpServerId: string,
    responseStream: NodeJS.WritableStream,
    lines: number = 100,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    // Try to get from memory first, or lazy-load from database
    const workload = await this.getOrLoadDeployment(mcpServerId);
    if (!workload) {
      await this.writeLogsUnavailableMessage(responseStream, mcpServerId);
      return;
    }

    await workload.streamLogs(responseStream, lines, abortSignal);
  }

  /**
   * Get the command for streaming logs from an MCP server
   */
  async getMcpServerLogsCommand(
    mcpServerId: string,
    lines: number = 100,
  ): Promise<string> {
    const workload = await this.getOrLoadDeployment(mcpServerId);
    return this.backend.logsCommand({
      mcpServerId,
      workload,
      lines,
      follow: true,
    });
  }

  /**
   * Get the command for describing pods for an MCP server
   */
  async getMcpServerDescribeCommand(mcpServerId: string): Promise<string> {
    const workload = await this.getOrLoadDeployment(mcpServerId);
    return this.backend.describeCommand({ mcpServerId, workload });
  }

  /**
   * Check if an MCP server has a running pod
   */
  async hasRunningPod(mcpServerId: string): Promise<boolean> {
    // Try to get from memory first, or lazy-load from database
    const workload = await this.getOrLoadDeployment(mcpServerId);
    if (!workload) {
      return false;
    }
    return workload.hasRunningPod();
  }

  /**
   * Get the appropriate command based on pod status
   * Returns logs command if pod is running, describe command otherwise
   */
  async getAppropriateCommand(
    mcpServerId: string,
    lines: number = 100,
  ): Promise<string> {
    const hasRunning = await this.hasRunningPod(mcpServerId);
    if (hasRunning) {
      return this.getMcpServerLogsCommand(mcpServerId, lines);
    }
    return this.getMcpServerDescribeCommand(mcpServerId);
  }

  /**
   * Exec into an MCP server's container, spawning an interactive shell.
   */
  async execIntoMcpServer(
    mcpServerId: string,
    stdin: import("node:stream").Readable,
    stdout: import("node:stream").Writable,
    stderr: import("node:stream").Writable,
  ): Promise<ExecSession> {
    const workload = await this.getOrLoadDeployment(mcpServerId);
    if (!workload) {
      throw new Error("MCP server not found");
    }
    return workload.execIntoContainer(stdin, stdout, stderr);
  }

  /**
   * Get the shell command for an MCP server
   */
  getExecCommand(mcpServerId: string): string {
    return this.backend.execCommand({
      mcpServerId,
      workload: this.mcpServerIdToDeploymentMap.get(mcpServerId),
    });
  }

  /**
   * Get all available tools from all running MCP servers
   */
  get allAvailableTools(): AvailableTool[] {
    return [];
  }

  /**
   * Refresh the state of all deployments from K8s.
   * Detects state changes like a running pod entering CrashLoopBackOff.
   */
  async refreshAllStates(options?: {
    ensureFreshAfterInFlight?: boolean;
  }): Promise<void> {
    // Single-flight: refreshState mutates per-deployment state and is not
    // concurrency-safe, so concurrent triggers (status polling, watch
    // events) coalesce onto the in-flight sweep.
    if (this.refreshAllStatesInFlight) {
      if (options?.ensureFreshAfterInFlight) {
        this.refreshAllStatesFollowUpRequested = true;
      }
      return this.refreshAllStatesInFlight;
    }
    this.refreshAllStatesInFlight = (async () => {
      do {
        this.refreshAllStatesFollowUpRequested = false;
        const deployments = Array.from(
          this.mcpServerIdToDeploymentMap.entries(),
        );
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        const replacedPhysicalDeployments = new Set<string>();
        // SPDX-SnippetEnd
        await mapWithConcurrency(
          // Bounded: each refresh makes several K8s API calls — unbounded
          // parallelism across a large install base is a steady source of API
          // Priority & Fairness throttling (429s).
          deployments,
          K8S_API_FANOUT_CONCURRENCY,
          async ([mcpServerId, deployment]) => {
            // SPDX-SnippetBegin
            // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
            // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
            const before = deployment.statusSummary;
            // SPDX-SnippetEnd
            await deployment.refreshState();
            await this.reloadIfReplacedByAnotherProcess(
              mcpServerId,
              deployment,
            );
            // SPDX-SnippetBegin
            // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
            // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
            const after = deployment.statusSummary;
            if (
              (before.podName && before.podName !== after.podName) ||
              deployment.wasReplacedByAnotherProcess ||
              (before.state === "running" && after.state !== "running")
            ) {
              replacedPhysicalDeployments.add(
                this.backend.physicalKey(deployment),
              );
            }
            // SPDX-SnippetEnd
          },
        ).catch(() => {});
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        if (replacedPhysicalDeployments.size > 0) {
          const invalidatedServerIds = deployments
            .filter(([, deployment]) =>
              replacedPhysicalDeployments.has(
                this.backend.physicalKey(deployment),
              ),
            )
            .map(([mcpServerId]) => mcpServerId);
          await this.notifyHibernationListeners(invalidatedServerIds);
        }
        // SPDX-SnippetEnd
      } while (this.refreshAllStatesFollowUpRequested);
    })();
    try {
      await this.refreshAllStatesInFlight;
    } finally {
      this.refreshAllStatesInFlight = undefined;
      if (this.refreshAllStatesFollowUpRequested) {
        await this.refreshAllStates(options);
      }
    }
  }

  /**
   * Subscribe to deployment-state refreshes triggered by K8s watch events.
   * Fired after a watch-triggered refreshAllStates() sweep completes, so
   * listeners (the websocket status push) can fan the fresh statusSummary out
   * to clients immediately instead of waiting for their next poll tick.
   * Returns an unsubscribe function.
   */
  onDeploymentStatesRefreshed(listener: () => void): () => void {
    this.stateRefreshListeners.add(listener);
    return () => {
      this.stateRefreshListeners.delete(listener);
    };
  }

  /**
   * Whether every expected deployment-state watch stream is currently open.
   * When true, cluster changes push state refreshes and pollers only need a
   * slow resync; when false (e.g. missing `watch` RBAC, connectivity loss),
   * pollers should fall back to their fast interval.
   */
  get deploymentStateWatchersActive(): boolean {
    return this.backend.isWatching;
  }

  /**
   * Get the runtime status summary
   */
  get statusSummary(): K8sRuntimeStatusSummary {
    return {
      status: this.status,
      mcpServers: Object.fromEntries(
        Array.from(this.mcpServerIdToDeploymentMap.entries()).map(
          ([mcpServerId, workload]) => [mcpServerId, workload.statusSummary],
        ),
      ),
    };
  }

  /**
   * Shutdown the runtime
   */
  async shutdown(): Promise<void> {
    logger.info("Shutting down MCP Server Runtime...");
    this.status = "stopped";

    this.stopWatchingWorkloads();
    this.backend.stopMaintenance();
    if (this.credentialRefreshTimer) clearInterval(this.credentialRefreshTimer);
    this.credentialRefreshTimer = undefined;

    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    if (this.idleHibernationSweepTimer) {
      clearInterval(this.idleHibernationSweepTimer);
      this.idleHibernationSweepTimer = undefined;
    }
    mcpActiveUseTracker.stop();
    this.wakeInFlightByPhysicalKey.clear();
    // SPDX-SnippetEnd
    this.hardResetInFlightByPhysicalKey.clear();
    if (this.hardResetStatusReconcileTimer) {
      clearInterval(this.hardResetStatusReconcileTimer);
      this.hardResetStatusReconcileTimer = undefined;
    }
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    this.hibernatedByUsAtByPhysicalKey.clear();
    this.foreignResumeCountByPhysicalKey.clear();
    this.foreignResumeCooldownTicks.clear();
    this.foreignReplicaOwners.clear();
    // SPDX-SnippetEnd

    // Stop all deployments
    const stopPromises = Array.from(this.mcpServerIdToDeploymentMap.keys()).map(
      async (serverId) => {
        try {
          await this.stopServer(serverId);
        } catch (error) {
          logger.error(
            { err: error },
            `Failed to stop MCP server deployment ${serverId} during shutdown:`,
          );
        }
      },
    );

    await Promise.allSettled(stopPromises);
    logger.info("MCP Server Runtime shutdown complete");
  }

  /**
   * One-shot startup pass that freezes each local install's K8s deployment
   * name into the DB. The live cluster is the source of truth: a row whose
   * DB name diverged from its running deployment (renamed via API before the
   * upgrade, never reinstalled) adopts the deployment's ACTUAL name, so
   * nothing churns — recomputing from the DB name is only safe for rows with
   * no live deployment at all.
   *
   * Multitenant catalogs share one deployment per catalog (the
   * `mcp-server-id` label carries the catalog id there — see
   * `getPodSelectorServerId`), so their name freezes onto the catalog row.
   *
   * Idempotent (already-frozen rows are skipped). Errors propagate — the
   * caller treats them as fatal to start().
   */
  private async adoptDeploymentNames(params: {
    localServers: McpServer[];
    localCatalogItems: CatalogItem[];
  }): Promise<void> {
    const { localServers, localCatalogItems } = params;
    const deploymentsBySelectorId =
      await this.backend.listWorkloads(localCatalogItems);

    // Duplicate deployments for one id are the historical orphan bug itself.
    // Prefer the one matching the legacy recompute (the row's current name
    // still points at it); otherwise adopt the newest. Losers stay
    // name-mismatched against the frozen name and the orphan sweep deletes
    // them.
    const pickLiveName = (
      selectorId: string,
      legacyRecompute: string,
    ): string | null => {
      const candidates = deploymentsBySelectorId.get(selectorId);
      if (!candidates || candidates.length === 0) return null;
      const legacyMatch = candidates.find(
        (candidate) => candidate.name === legacyRecompute,
      );
      if (legacyMatch) return legacyMatch.name;
      const newest = [...candidates].sort(
        (a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0),
      )[0];
      return newest.name;
    };

    let adopted = 0;
    let recomputed = 0;
    const frozenByCatalogId = new Map<string, string>();

    for (let i = 0; i < localServers.length; i++) {
      const server = localServers[i];
      const catalog = localCatalogItems[i];

      if (catalog?.multitenant && server.catalogId) {
        // Shared deployment — freeze on the catalog row, once per catalog.
        if (catalog.deploymentName || frozenByCatalogId.has(catalog.id)) {
          continue;
        }
        const legacyRecompute = K8sDeployment.constructDeploymentName(
          server,
          catalog,
        );
        const liveName = pickLiveName(catalog.id, legacyRecompute);
        const frozen = liveName ?? legacyRecompute;
        await InternalMcpCatalogModel.setDeploymentName({
          id: catalog.id,
          deploymentName: frozen,
        });
        frozenByCatalogId.set(catalog.id, frozen);
        if (liveName) adopted++;
        else recomputed++;
        continue;
      }

      if (server.deploymentName) continue;
      const legacyRecompute = K8sDeployment.constructDeploymentName(
        server,
        catalog,
      );
      const liveName = pickLiveName(server.id, legacyRecompute);
      const frozen = liveName ?? legacyRecompute;
      await McpServerModel.setDeploymentName({
        id: server.id,
        deploymentName: frozen,
      });
      // Mutate in place — the same row objects feed startServer, the egress
      // reconcile, and the orphan sweep this startup.
      server.deploymentName = frozen;
      if (liveName) adopted++;
      else recomputed++;
    }

    // start() fetches a separate catalog object per install, so every copy of
    // a just-frozen multitenant catalog must be updated — not only the one
    // that happened to trigger the freeze.
    if (frozenByCatalogId.size > 0) {
      for (const catalog of localCatalogItems) {
        if (!catalog) continue;
        const frozen = frozenByCatalogId.get(catalog.id);
        if (frozen && !catalog.deploymentName) {
          catalog.deploymentName = frozen;
        }
      }
    }

    if (adopted > 0 || recomputed > 0) {
      logger.info(
        { adopted, recomputed },
        "Froze MCP deployment names (adopted from live cluster / recomputed for rows with no deployment)",
      );
    }
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  private startCredentialRefresh(): void {
    if (this.credentialRefreshTimer) clearInterval(this.credentialRefreshTimer);
    this.credentialRefreshTimer = setInterval(() => {
      if (this.credentialRefreshInFlight) return;
      this.credentialRefreshInFlight = true;
      const refresh = async () => {
        const seen = new Set<string>();
        for (const [id, workload] of this.mcpServerIdToDeploymentMap) {
          const deployment = this.kubernetesDeployment(workload);
          if (
            !deployment?.hasCredentialBindings ||
            !(await deployment.usesRenewableCredentials())
          )
            continue;
          const key = this.backend.physicalKey(deployment);
          if (seen.has(key)) continue;
          seen.add(key);
          try {
            await this.refreshServerCredentials(id);
          } catch {
            logger.debug(
              { mcpServerId: id },
              "MCP credential renewal will retry after draining or provider recovery",
            );
          }
        }
      };
      trackBackgroundWork(
        refresh().finally(() => {
          this.credentialRefreshInFlight = false;
        }),
      );
    }, 30_000);
    this.credentialRefreshTimer.unref?.();
  }

  private async refreshServerCredentials(
    mcpServerId: string,
    includeSleeping = false,
  ): Promise<void> {
    if (!this.isEnabled) return;
    const deployment = this.kubernetesDeployment(
      await this.getOrLoadDeployment(mcpServerId),
    );
    if (!deployment?.hasCredentialBindings) return;
    const renewal = await deployment.getCredentialRenewal({ includeSleeping });
    if (!renewal || renewal.refreshAt > Date.now()) return;
    await McpDeploymentLeaseModel.withLeaseWhenAvailable(
      {
        scope: MCP_DEPLOYMENT_TRANSITION_LEASE_SCOPE,
        key: this.backend.physicalKey(deployment),
        timeoutMs: MCP_DEPLOYMENT_TRANSITION_DEADLINE_MS,
      },
      async (lease) => {
        const current = await deployment.getCredentialRenewal({
          includeSleeping,
        });
        if (!current || current.refreshAt > Date.now()) return;
        const siblings = await this.resolveSiblingServerIds(mcpServerId);
        const usedAt = await McpServerModel.getLatestUsageAt(siblings);
        if (
          siblings.some(
            (id) => mcpActiveUseTracker.getActiveUseCount(id) > 0,
          ) ||
          (usedAt && Date.now() - usedAt.getTime() < 120_000)
        ) {
          throw new ApiError(
            503,
            "MCP credential renewal is draining active calls. Retry shortly.",
          );
        }
        const server = await McpServerModel.findById(mcpServerId);
        const catalog = server?.catalogId
          ? await InternalMcpCatalogModel.findById(server.catalogId)
          : null;
        if (!server || !catalog) return;
        const organizationId =
          catalog.organizationId ?? (await OrganizationModel.getFirst())?.id;
        if (!organizationId)
          throw new Error("Credential organization is unavailable");
        // Resolve before stopping the old process. A provider outage must not destroy it.
        const resolvedCredentials = await resolveMcpCredentials({
          organizationId,
          userId: server.ownerId,
          installationScope: server.scope,
          environment: catalog.localConfig?.environment ?? [],
        });
        await lease.assertOwned();
        if (
          await McpServerRuntimeManager.isSharedMultitenantDeployment(
            mcpServerId,
          )
        ) {
          await this.reinstallSharedDeployment(catalog.id, {
            awaitDeletion: true,
            transitionLease: lease,
            resolvedCredentials,
          });
        } else {
          await McpHttpSessionModel.deleteByMcpServerId(mcpServerId);
          await this.notifyHibernationListeners([mcpServerId]);
          await deployment.stopDeployment({
            uidPrecondition: true,
            awaitDeletion: true,
            assertOwned: () => lease.assertOwned(),
            runFencedMutation: (mutation) => lease.runFencedMutation(mutation),
          });
          this.mcpServerIdToDeploymentMap.delete(mcpServerId);
          await this.startServer(server, undefined, undefined, {
            transitionLease: lease,
            resolvedCredentials,
          });
          const replacement = await this.getOrLoadDeployment(mcpServerId);
          await replacement?.waitForDeploymentReady(60, 2000);
        }
        await lease.assertOwned();
        logger.info(
          { mcpServerId },
          "Renewed MCP workload credentials and replaced its process",
        );
      },
    );
  }
  // SPDX-SnippetEnd

  // === Idle hibernation ===

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  /**
   * Start the periodic idle-hibernation sweep. The timer runs whenever the
   * operator has not hard-disabled the feature — whether hibernation is
   * licensed and switched on for the organization is decided per TICK, since
   * an administrator can flip the toggle while the process is up.
   *
   * Half the idle window keeps the worst-case over-idle time at ~1.5× the
   * window, capped at 60 s so large windows still notice idleness promptly.
   * No immediate sweep: nothing can be past the idle window right at startup.
   */
  private startIdleHibernationSweeper(): void {
    if (this.idleHibernationSweepTimer) {
      clearInterval(this.idleHibernationSweepTimer);
      this.idleHibernationSweepTimer = undefined;
    }
    mcpActiveUseTracker.stop();
    // Demand protection must outlive local rollout skew: another replica can
    // still be sweeping even when this one has the feature disabled.
    mcpActiveUseTracker.start();

    if (!isIdleHibernationOffered()) {
      logger.info("MCP idle hibernation is disabled by configuration");
      return;
    }

    const windowSeconds = idleHibernationWindowSeconds();

    this.idleHibernationSweepTimer = setInterval(
      () => {
        // Skip the tick while the previous sweep (DB reads + K8s patch
        // fan-out) is still running.
        if (this.idleHibernationSweepInFlight) return;
        // Deadline as the self-heal catch-all: a sweep that never settles
        // would hold this guard and silently stop hibernation platform-wide
        // until a restart. Releasing the guard lets the next tick retry; the
        // abandoned sweep's patches stay CAS-guarded.
        this.idleHibernationSweepInFlight = withDeadline(
          this.sweepIdleDeployments(),
          SWEEP_DEADLINE_MS,
          () =>
            new Error(
              "the sweep did not settle within its deadline; releasing the in-flight guard",
            ),
        )
          .catch((err) => {
            logger.warn({ err }, "MCP idle-hibernation sweep failed");
          })
          .finally(() => {
            this.idleHibernationSweepInFlight = undefined;
          });
      },
      Math.min(windowSeconds / 2, 60) * 1000,
    );
    // Don't keep the process alive just for the sweeper
    this.idleHibernationSweepTimer.unref?.();
  }

  /**
   * One sweep of the idle-hibernation lifecycle. The manager owns the
   * deployment cache and the sibling bookkeeping; WHEN a group may sleep is
   * decided in the enterprise hibernation module.
   */
  private async sweepIdleDeployments(): Promise<void> {
    if (!this.isEnabled) return;
    await sweepIdleDeployments(this.hibernationHost);
  }
  // SPDX-SnippetEnd

  /**
   * Perform the actual hard reset for {@link hardResetDeployment}
   * (single-flighted per physical deployment by the caller).
   */
  private async runHardReset(params: {
    mcpServer: McpServer;
    deployment: McpWorkload;
    leases: ClusterLeaseGuard[];
    physicalKey: string;
    resetServerIds: string[];
    getStatusMarker: () => string;
    setStatusMarker: (marker: string) => void;
  }): Promise<McpServerHardResetResult> {
    const {
      mcpServer,
      deployment,
      leases,
      physicalKey,
      resetServerIds,
      getStatusMarker,
      setStatusMarker,
    } = params;
    const hardResetLease = leases[0];
    const transitionLease = leases[1];
    if (!hardResetLease || !transitionLease) {
      throw new Error("Hard reset started without both lifecycle leases");
    }
    const assertLeases = async () => {
      for (const lease of leases) await lease.assertOwned();
    };
    const mcpServerId = mcpServer.id;
    const selectorId =
      await McpServerRuntimeManager.resolvePodSelectorServerId(mcpServer);

    logger.info(
      { mcpServerId, physicalKey },
      "Hard-resetting a stuck MCP server deployment",
    );

    await assertLeases();

    // Dropping the K8sDeployment objects takes their cached pod telemetry
    // (name, age, restart count) with them, and is what keeps the idle sweeper
    // off this deployment for the rest of the reset: the sweep only ever
    // considers deployments this map holds.
    for (const serverId of resetServerIds) {
      this.mcpServerIdToDeploymentMap.delete(serverId);
    }

    // Delete only the Deployment. Service, Secret and policies are declarative
    // and the recreate reconciles them in place; deleting them adds no recovery
    // value but creates extra split-brain mutations if a lease expires. The
    // Deployment delete itself is UID-preconditioned, so a stalled holder can
    // never delete a replacement created by a newer holder.
    await assertLeases();
    await transitionLease.runFencedMutation(() =>
      deployment.stopDeployment({ uidPrecondition: true }),
    );
    await assertLeases();
    const teardown = await this.backend.awaitTermination(deployment, {
      selectorId,
      mcpServerId,
      lease: {
        assertOwned: assertLeases,
        runFencedMutation: transitionLease.runFencedMutation,
      },
    });
    await assertLeases();

    if (teardown.outcome !== "unverified") {
      const pendingMarker = getStatusMarker();
      const teardownMarker = markHardResetTeardownComplete(pendingMarker);
      try {
        const updatedIds = await writeHardResetStatuses({
          mcpServerIds: resetServerIds,
          status: "pending",
          error: teardownMarker,
          expectedMarker: pendingMarker,
          runFencedMutation: hardResetLease.runFencedMutation,
        });
        if (updatedIds.length !== new Set(resetServerIds).size) {
          throw new Error(
            "Could not advance every hard-reset status marker after teardown",
          );
        }
        setStatusMarker(teardownMarker);
      } catch (error) {
        // Recovery remains conservative without this phase: it will report an
        // interrupted reset as an error rather than mistake somebody else's
        // replacement Deployment for this reset's success. Keep rebuilding so
        // a transient status-store failure does not leave the workload absent.
        logger.warn(
          { err: error, mcpServerIds: resetServerIds },
          "Could not persist the hard-reset teardown-complete marker",
        );
      }
    }

    // Durable HTTP sessions and pooled MCP connections both address a pod that
    // no longer exists, and the demand watermarks describe a deployment that no
    // longer exists. The post-hibernate listener registry is this runtime's only
    // handle on mcp-client's connection pool (a callback registry avoids a
    // manager→mcp-client import cycle), and a reset invalidates those pools for
    // exactly the reason a hibernate does.
    for (const serverId of resetServerIds) {
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      mcpActiveUseTracker.remove(serverId);
      // SPDX-SnippetEnd
      try {
        await McpHttpSessionModel.deleteByMcpServerId(serverId);
      } catch (error) {
        logger.warn(
          { err: error, mcpServerId: serverId },
          "Failed to delete durable MCP HTTP sessions during a hard reset",
        );
      }
    }
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    await this.notifyHibernationListeners(resetServerIds);
    // SPDX-SnippetEnd
    await assertLeases();

    // A multitenant catalog runs ONE deployment for every install on it, so the
    // rebuild is catalog-level: per-install starts would race to create the
    // same Deployment and all but the first would get a 409.
    const shared =
      await McpServerRuntimeManager.isSharedMultitenantDeployment(mcpServerId);
    const catalogId = mcpServer.catalogId;
    const rebuild: McpServerHardResetResult["rebuild"] =
      teardown.outcome === "unverified"
        ? {
            outcome: "not-ready",
            reason: `the old deployment teardown could not be verified; rebuild was skipped to avoid running the old and the new server together (${teardown.reason})`,
          }
        : await this.rebuildAfterHardReset({
            mcpServer,
            shared,
            catalogId,
            transitionLease,
          });
    await assertLeases();

    const result: McpServerHardResetResult = {
      mcpServerId,
      physicalDeployment: physicalKey,
      resetServerIds,
      teardown,
      recreated:
        teardown.outcome === "unverified"
          ? false
          : shared && catalogId
            ? { target: "shared-catalog-deployment", catalogId }
            : { target: "install-deployment" },
      rebuild,
    };
    logger.info(result, "Hard reset of an MCP server deployment completed");
    return result;
  }

  /**
   * Recover hard-reset installation rows whose reporting process disappeared.
   * Exact operation markers make every repair compare-and-set safe: a stale
   * sweep cannot overwrite a newer install or reset result.
   */
  private async reconcileInterruptedHardResets(): Promise<void> {
    const rows = await McpServerModel.findPendingInstallationsByErrorPrefix(
      HARD_RESET_STATUS_MARKER_PREFIX,
    );
    const groups = new Map<
      string,
      {
        marker: NonNullable<ReturnType<typeof parseHardResetStatusMarker>>;
        ids: string[];
      }
    >();
    for (const row of rows) {
      const marker = parseHardResetStatusMarker(row.localInstallationError);
      if (!marker || !row.localInstallationError) continue;
      const group = groups.get(row.localInstallationError);
      if (group) group.ids.push(row.id);
      else groups.set(row.localInstallationError, { marker, ids: [row.id] });
    }

    await mapWithConcurrency(
      Array.from(groups.entries()),
      K8S_API_FANOUT_CONCURRENCY,
      async ([statusMarker, group]) => {
        try {
          await McpDeploymentLeaseModel.withLease(
            {
              scope: HARD_RESET_LEASE_SCOPE,
              key: group.marker.physicalDeployment,
            },
            async () => {
              const representativeId = group.ids[0];
              if (!representativeId) return;
              const deployment =
                await this.getOrLoadDeployment(representativeId);
              const ageMs = Date.now() - group.marker.startedAtMs;
              let finalStatus: "success" | "error" | undefined;
              let error: string | null = null;

              if (deployment) {
                const live = await this.backend.readInstance(deployment);
                const originalUid = group.marker.originalDeploymentUid;
                const legacyCreationTime = live?.createdAt?.getTime();
                const replacementObserved =
                  group.marker.phase === "teardown-complete" &&
                  !!live &&
                  (originalUid === null ||
                    (typeof originalUid === "string" &&
                      typeof live.id === "string" &&
                      live.id !== originalUid) ||
                    (originalUid === undefined &&
                      legacyCreationTime !== undefined &&
                      legacyCreationTime >= group.marker.startedAtMs));

                await (
                  deployment as {
                    refreshState(options: {
                      skipWakeCompletion: boolean;
                    }): Promise<void>;
                  }
                ).refreshState({ skipWakeCompletion: true });
                const summary = deployment.statusSummary;
                const deploymentRecovered =
                  replacementObserved && live.recovered;
                if (deploymentRecovered) {
                  finalStatus = "success";
                } else if (summary.state === "failed") {
                  finalStatus = "error";
                  error =
                    summary.message || "Hard-reset deployment recovery failed";
                }
              }

              if (
                !finalStatus &&
                ageMs >= HARD_RESET_STATUS_RECOVERY_GRACE_MS
              ) {
                finalStatus = "error";
                error =
                  "Hard reset was interrupted and deployment recovery did not complete";
              }
              if (!finalStatus) return;

              await writeHardResetStatuses({
                mcpServerIds: group.ids,
                status: finalStatus,
                error,
                expectedMarker: statusMarker,
              });
            },
          );
        } catch (error) {
          if (error instanceof ClusterLeaseHeldError) return;
          logger.warn(
            {
              err: error,
              physicalDeployment: group.marker.physicalDeployment,
              mcpServerIds: group.ids,
            },
            "Failed to reconcile an interrupted MCP hard reset",
          );
        }
      },
    );
  }

  private startHardResetStatusReconciler(): void {
    if (this.hardResetStatusReconcileTimer) {
      clearInterval(this.hardResetStatusReconcileTimer);
    }
    const reconcile = () => {
      if (this.hardResetStatusReconcileInFlight) return;
      this.hardResetStatusReconcileInFlight =
        this.reconcileInterruptedHardResets()
          .catch((error) => {
            logger.warn(
              { err: error },
              "Failed to sweep interrupted MCP hard-reset statuses",
            );
          })
          .finally(() => {
            this.hardResetStatusReconcileInFlight = undefined;
          });
    };
    reconcile();
    this.hardResetStatusReconcileTimer = setInterval(
      reconcile,
      HARD_RESET_STATUS_RECONCILE_INTERVAL_MS,
    );
    this.hardResetStatusReconcileTimer.unref?.();
  }

  /**
   * Recreate the destroyed deployment and confirm it is actually serving.
   *
   * `freshImagePull` is the point of the escape hatch — a reset must never come
   * back on a node-cached image that may itself be what wedged the server. The
   * recreate re-stamps last-used, so the next sweep cannot hibernate what it
   * just rebuilt (the teardown cleared the old watermark).
   *
   * A rebuild that never comes up is reported, not thrown: the teardown already
   * happened, and an administrator recovering a wedged server needs to know
   * what it did — which pods were force-killed, which installs were swept up —
   * precisely in the case where the rebuild left them worse off.
   */
  private async rebuildAfterHardReset(params: {
    mcpServer: McpServer;
    shared: boolean;
    catalogId: string | null;
    transitionLease: ClusterLeaseGuard;
  }): Promise<McpServerHardResetResult["rebuild"]> {
    const { mcpServer, shared, catalogId, transitionLease } = params;
    try {
      if (shared && catalogId) {
        await this.reinstallSharedDeployment(catalogId, {
          freshImagePull: true,
          // The readiness confirmation below is this rebuild's only one: the
          // catalog path's own ready-wait would double what a reset budgets,
          // and it watches the representative install rather than the caller.
          awaitReady: false,
          transitionLease,
        });
      } else {
        await this.startServer(mcpServer, undefined, undefined, {
          freshImagePull: true,
          transitionLease,
        });
      }
      // Both recreate paths return once the Deployment OBJECT exists, which
      // says nothing about whether anything is serving behind it. Confirmed
      // against the CALLER's own view of the deployment, so a multitenant
      // rebuild is checked as the caller sees it rather than through whichever
      // install happened to represent the catalog.
      const rebuilt = await this.getOrLoadDeployment(mcpServer.id);
      if (!rebuilt) {
        return {
          outcome: "not-ready",
          reason: "the rebuilt deployment could not be resolved in the runtime",
        };
      }
      await rebuilt.waitForDeploymentReady(
        HARD_RESET_READY_ATTEMPTS,
        HARD_RESET_READY_INTERVAL_MS,
      );
      return { outcome: "ready" };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.error(
        { err: error, mcpServerId: mcpServer.id },
        "Rebuilt MCP server deployment did not come up after a hard reset",
      );
      return { outcome: "not-ready", reason };
    }
  }

  /**
   * The `mcp-server-id` label value stamped on a deployment's pods: the catalog
   * id for a multitenant catalog (one Deployment serves every install on it),
   * the install id otherwise — the identity K8sDeployment writes into the pod
   * template and selects on.
   */
  private static async resolvePodSelectorServerId(
    mcpServer: McpServer,
  ): Promise<string> {
    if (!mcpServer.catalogId) return mcpServer.id;
    const catalogItem = await InternalMcpCatalogModel.findById(
      mcpServer.catalogId,
    );
    return catalogItem?.multitenant ? mcpServer.catalogId : mcpServer.id;
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  /**
   * Perform the actual wake for {@link ensureAwake} (single-flighted per
   * physical deployment by the caller).
   */
  private async wakeDeployment(
    mcpServerId: string,
    deployment: K8sDeployment,
    lease?: ClusterLeaseGuard,
  ): Promise<void> {
    await wakeDeployment({
      host: this.hibernationHost,
      mcpServerId,
      deployment,
      lease,
    });
  }
  // SPDX-SnippetEnd

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  /**
   * Refuse demand for a deployment a hard reset currently owns.
   *
   * There is nothing to wake mid-reset: the Deployment is being deleted, so a
   * scale-up patch would either land on an object that is going away or fight
   * the rebuild that replaces it. Waiting for the reset instead is no kinder —
   * a teardown plus a fresh image pull runs for minutes, well past any tool
   * call's patience — so demand is told now, in the terms the demand lane
   * already understands: retryable, and not the caller's fault.
   */
  private assertNotHardResetting(deployment: McpWorkload): void {
    const key = this.backend.physicalKey(deployment);
    if (!this.hardResetInFlightByPhysicalKey.has(key)) return;
    throw new McpServerHardResetInProgressError(
      deployment.statusSummary.serverName,
    );
  }
  // SPDX-SnippetEnd

  /**
   * Tears down a server's workload where it no longer belongs. False when the
   * workload could not be looked up, so nothing was removed.
   */
  private async removeFromPlacement(
    mcpServerId: string,
    placement: string,
  ): Promise<boolean> {
    const deployment = await this.getOrLoadDeployment(mcpServerId, {
      namespaceOverride: placement,
    });
    if (!deployment) return false;
    await McpDeploymentLeaseModel.withLeaseWhenAvailable(
      {
        scope: MCP_DEPLOYMENT_TRANSITION_LEASE_SCOPE,
        key: this.backend.physicalKey(deployment),
        timeoutMs: MCP_DEPLOYMENT_TRANSITION_DEADLINE_MS,
      },
      (lease) =>
        deployment.removeDeployment({
          runFencedMutation: lease.runFencedMutation,
          uidPrecondition: true,
        }),
    );
    return true;
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  /**
   * The manager surface the hibernation lifecycle runs against. Built here so
   * every method behind it can stay private — the module needs the runtime's
   * bookkeeping, not its internals.
   */
  private get hibernationHost(): HibernationRuntimeHost {
    return {
      loadedDeployments: this.hibernatableDeployments,
      physicalDeploymentKey: (deployment) =>
        this.backend.physicalKey(deployment),
      resolveSiblingServerIds: (mcpServerId) =>
        this.resolveSiblingServerIds(mcpServerId),
      resolveSiblingServerIdsSafe: (mcpServerId) =>
        this.resolveSiblingServerIdsSafe(mcpServerId),
      setCachedStateForSiblings: (siblingIds, state) =>
        this.setCachedStateForSiblings(siblingIds, state),
      ensureAwake: (mcpServerId) => this.ensureAwake(mcpServerId),
      notifyHibernated: (mcpServerIds) =>
        this.notifyHibernationListeners(mcpServerIds),
      noteHibernatedByUs: (deployment) => {
        this.hibernatedByUsAtByPhysicalKey.set(
          this.backend.physicalKey(deployment),
          Date.now(),
        );
      },
      isReplicaCountOwnedElsewhere: (
        deployment,
        latestUsageAt,
        runFencedMutation,
      ) =>
        this.isReplicaCountOwnedElsewhere(
          deployment,
          latestUsageAt,
          runFencedMutation,
        ),
    };
  }

  /**
   * Whether another controller keeps restoring this deployment's replicas, and
   * count this observation towards that verdict.
   *
   * Called only for a deployment the sweeper already believes is running. If
   * we are the ones who put it to sleep and did not wake it again, it came
   * back on its own.
   */
  private async isReplicaCountOwnedElsewhere(
    deployment: K8sDeployment,
    latestUsageAt: Date,
    runFencedMutation: ClusterLeaseGuard["runFencedMutation"],
  ): Promise<boolean> {
    const key = this.backend.physicalKey(deployment);
    if (this.foreignReplicaOwners.has(key)) return true;

    // Serving out a cooldown from an earlier resume.
    const cooling = this.foreignResumeCooldownTicks.get(key) ?? 0;
    if (cooling > 0) {
      this.foreignResumeCooldownTicks.set(key, cooling - 1);
      return true;
    }

    const hibernatedAt = this.hibernatedByUsAtByPhysicalKey.get(key);
    if (hibernatedAt === undefined) return false;
    this.hibernatedByUsAtByPhysicalKey.delete(key);

    // Demand on another replica is committed before that replica wakes. This
    // timestamp therefore proves the resume was ours, even though this process
    // did not own the wake promise or update its local bookkeeping.
    if (latestUsageAt.getTime() >= hibernatedAt) {
      this.foreignResumeCountByPhysicalKey.delete(key);
      this.foreignResumeCooldownTicks.delete(key);
      return false;
    }

    const resumes = (this.foreignResumeCountByPhysicalKey.get(key) ?? 0) + 1;
    this.foreignResumeCountByPhysicalKey.set(key, resumes);
    if (resumes >= FOREIGN_RESUME_LIMIT) {
      const marked = await deployment.markForeignReplicaOwner({
        runFencedMutation,
      });
      if (!marked) return true;
      this.foreignReplicaOwners.add(key);
      logger.warn(
        {
          physicalDeployment: key,
          serverName: deployment.statusSummary.serverName,
        },
        "MCP deployment replica count is owned by another controller; disabling idle hibernation until explicit demand",
      );
      return true;
    }
    // Back off rather than disqualify. One resume is not proof that another
    // controller owns the replicas — a wake on a different replica looks
    // identical from here — so a permanent ban would switch hibernation off
    // for a deployment that is merely busy elsewhere. Doubling the wait
    // bounds the pod churn either way, and a deployment whose real owner
    // stops fighting is picked back up on the next attempt.
    this.foreignResumeCooldownTicks.set(
      key,
      2 ** Math.min(resumes, FOREIGN_RESUME_COOLDOWN_MAX_EXPONENT),
    );
    return true;
  }

  /**
   * The deployment cache as the idle sweeper is allowed to see it: anything a
   * hard reset currently owns is hidden, because hibernating a deployment
   * mid-reset would scale a Deployment the reset is in the middle of rebuilding.
   */
  private get hibernatableDeployments(): ReadonlyMap<string, K8sDeployment> {
    if (!this.kubernetes) return new Map();
    if (this.hardResetInFlightByPhysicalKey.size === 0) {
      return this.mcpServerIdToDeploymentMap as Map<string, K8sDeployment>;
    }
    const visible = new Map<string, K8sDeployment>();
    for (const [mcpServerId, workload] of this.mcpServerIdToDeploymentMap) {
      const deployment = this.kubernetesDeployment(workload);
      if (!deployment) continue;
      const key = this.backend.physicalKey(deployment);
      if (this.hardResetInFlightByPhysicalKey.has(key)) continue;
      visible.set(mcpServerId, deployment);
    }
    return visible;
  }
  // SPDX-SnippetEnd

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  /**
   * Fire every registered lifecycle listener (mcp-client's pooled connection
   * invalidation). A throwing listener must not abandon the rest.
   */
  private async notifyHibernationListeners(
    mcpServerIds: string[],
  ): Promise<void> {
    for (const listener of this.hibernationListeners) {
      try {
        await listener(mcpServerIds);
      } catch (error) {
        logger.warn(
          { err: error, mcpServerIds },
          "MCP deployment lifecycle listener failed",
        );
      }
    }
  }
  // SPDX-SnippetEnd

  /**
   * All non-deleted mcp_server rows sharing the given server's physical K8s
   * deployment: a multitenant catalog runs ONE deployment for every install
   * on the catalog (each install holding its own alias K8sDeployment object);
   * a single-tenant deployment belongs to exactly its own row.
   */
  private async resolveSiblingServerIds(
    mcpServerId: string,
  ): Promise<string[]> {
    const mcpServer = await McpServerModel.findById(mcpServerId);
    if (!mcpServer?.catalogId) return [mcpServerId];
    const catalogItem = await InternalMcpCatalogModel.findById(
      mcpServer.catalogId,
    );
    if (!catalogItem?.multitenant) return [mcpServerId];
    const siblingIds = (
      await McpServerModel.findByCatalogId(mcpServer.catalogId)
    ).map((sibling) => sibling.id);
    // findByCatalogId filters soft-deleted rows; keep the caller's id even if
    // its row is mid-delete so its own alias state is still covered.
    return siblingIds.includes(mcpServerId)
      ? siblingIds
      : [mcpServerId, ...siblingIds];
  }

  /**
   * {@link resolveSiblingServerIds} that degrades to just the caller's id on a
   * DB error — used where sibling resolution follows an already-performed K8s
   * transition and must not turn a completed wake into a rejection.
   */
  private async resolveSiblingServerIdsSafe(
    mcpServerId: string,
  ): Promise<string[]> {
    try {
      return await this.resolveSiblingServerIds(mcpServerId);
    } catch (error) {
      logger.warn(
        { err: error, mcpServerId },
        "Failed to resolve MCP deployment siblings; updating only the caller's state",
      );
      return [mcpServerId];
    }
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  /**
   * Mirror a hibernation state transition onto EVERY loaded sibling alias.
   * K8sDeployment only transitions the object a lifecycle method was called
   * on, but multitenant siblings each hold a distinct object for the same
   * physical deployment — without this, a sibling's cached state would say
   * "running" for a pod we just scaled away.
   */
  private setCachedStateForSiblings(
    siblingIds: string[],
    state: McpDeploymentState,
  ): void {
    for (const siblingId of siblingIds) {
      this.kubernetesDeployment(
        this.mcpServerIdToDeploymentMap.get(siblingId),
      )?.syncStateFromSibling(state);
    }
  }
  // SPDX-SnippetEnd

  private async writeLogsUnavailableMessage(
    responseStream: NodeJS.WritableStream,
    mcpServerId: string,
  ): Promise<void> {
    if ("destroyed" in responseStream && responseStream.destroyed) {
      return;
    }

    const reason = this.backend.isReady
      ? "Deployment not loaded in runtime."
      : `${this.runtimeName} runtime is not configured on this instance.`;
    const command = await this.getMcpServerDescribeCommand(mcpServerId);
    const message = [
      "Unable to stream logs for this MCP server.",
      reason,
      "Try running:",
      command,
      "",
    ].join("\n");

    responseStream.write(message);
    responseStream.end();
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  /**
   * Start ONLY the deployment-state watch streams — the entry point for the
   * dedicated worker process, which consumes cluster state but never
   * reconciles it. A worker wakes servers on demand and then trusts its
   * cached "running": without the watchers, a hibernation performed by a web
   * replica leaves that cache stale for the process lifetime, and every
   * later scheduled call takes ensureAwake's cached-running fast path
   * straight into a zero-replica Service. The full start() deliberately
   * stays web-only — its reconcile pass, idle sweeper, pod reaper and image
   * pre-puller must not run once per worker. Idempotent; a no-op when the
   * runtime is not configured.
   */
  startStateWatchersOnly(): void {
    if (!this.isEnabled || this.backend.watchStarted) return;
    this.startWatchingWorkloads();
  }
  // SPDX-SnippetEnd

  private startWatchingWorkloads(): void {
    this.backend.startWatching(this.mcpServerIdToDeploymentMap.values());
  }

  private stopWatchingWorkloads(): void {
    this.backend.stopWatching();
    if (this.watchRefreshDebounceTimer) {
      clearTimeout(this.watchRefreshDebounceTimer);
      this.watchRefreshDebounceTimer = undefined;
    }
  }

  private markBackendUnavailable(): void {
    this.status = "error";
    this.rejectDeploymentNamesAdopted(
      new Error(
        `${this.runtimeName} runtime failed to initialize; deployment names were not adopted`,
      ),
    );
  }

  /**
   * Finishes a start that had to wait, unless the server was uninstalled or
   * restarted meanwhile. The workload keeps the error of a failed one.
   */
  private finishStartLater(params: {
    mcpServerId: string;
    workload: McpWorkload;
    waitingFor: Promise<void>;
    /** Asks `isWanted` once it holds the lease. */
    start: (isWanted: () => Promise<boolean>) => Promise<StartedWorkload>;
  }): void {
    const { mcpServerId, workload, waitingFor, start } = params;
    // An uninstall drops the workload under the same lease, before its row.
    const isWanted = async () =>
      this.mcpServerIdToDeploymentMap.get(mcpServerId) === workload &&
      Boolean(await McpServerModel.findById(mcpServerId));
    trackBackgroundWork(
      startAfter(waitingFor, () => start(isWanted))
        .catch((error) => {
          logger.error({ err: error, mcpServerId }, "MCP server did not start");
        })
        .finally(() => this.scheduleWatchTriggeredRefresh()),
    );
  }

  /**
   * Gets the image for a rebuild while the old workload still serves. When
   * that fails the old one stays, unless its network policy forbids it.
   */
  private async prepareImage(params: {
    mcpServer: McpServer;
    workload: McpWorkload;
    fresh: boolean | undefined;
    lease?: ClusterLeaseGuard;
  }): Promise<void> {
    if (!this.backend.prepareImage) return;
    const { mcpServer, workload, fresh = false } = params;
    const catalogItem = mcpServer.catalogId
      ? await InternalMcpCatalogModel.findById(mcpServer.catalogId)
      : null;
    try {
      await this.backend.prepareImage(catalogItem, { fresh });
    } catch (error) {
      const enforce = async (lease: ClusterLeaseGuard) => {
        workload.setEffectiveNetworkPolicy(
          await this.resolveNetworkPolicyForDeployment({
            mcpServer,
            catalogItem,
          }),
        );
        await this.backend.applyNetworkPolicy(workload, lease);
      };
      if (params.lease) await enforce(params.lease);
      else {
        await McpDeploymentLeaseModel.withLeaseWhenAvailable(
          {
            scope: MCP_DEPLOYMENT_TRANSITION_LEASE_SCOPE,
            key: this.backend.physicalKey(workload),
            timeoutMs: MCP_DEPLOYMENT_TRANSITION_DEADLINE_MS,
          },
          enforce,
        );
      }
      throw error;
    }
  }

  private get runtimeName(): string {
    return this.kubernetes ? "Kubernetes" : "Docker";
  }

  /** Hibernation and credential renewal exist only on Kubernetes. */
  private get kubernetes(): KubernetesRuntimeBackend | undefined {
    return this.backend instanceof KubernetesRuntimeBackend
      ? this.backend
      : undefined;
  }

  private kubernetesDeployment(
    workload: McpWorkload | undefined,
  ): K8sDeployment | undefined {
    return this.kubernetes ? (workload as K8sDeployment) : undefined;
  }

  /**
   * Another process restarted this install: the Deployment under its name is
   * a new one. The cached object still holds the catalog row, install row and
   * endpoint it was built from, so rebuild it from the current rows — the same
   * load a process does the first time it meets an install.
   */
  private async reloadIfReplacedByAnotherProcess(
    mcpServerId: string,
    deployment: McpWorkload,
  ): Promise<void> {
    if (
      !deployment.wasReplacedByAnotherProcess ||
      this.mcpServerIdToDeploymentMap.get(mcpServerId) !== deployment
    ) {
      return;
    }
    logger.info(
      { mcpServerId },
      "MCP server deployment was replaced by another process; reloading it",
    );
    this.mcpServerIdToDeploymentMap.delete(mcpServerId);
    await this.getOrLoadDeployment(mcpServerId);
  }

  /**
   * Coalesce bursts of watch events (a rollout emits many per pod) into one
   * refreshAllStates() sweep, then notify listeners so fresh states are
   * pushed to websocket subscribers immediately.
   */
  private scheduleWatchTriggeredRefresh(): void {
    if (this.watchRefreshDebounceTimer) return;
    this.watchRefreshDebounceTimer = setTimeout(() => {
      this.watchRefreshDebounceTimer = undefined;
      void this.refreshAllStates({ ensureFreshAfterInFlight: true })
        .then(() => {
          for (const listener of this.stateRefreshListeners) {
            try {
              listener();
            } catch (error) {
              logger.error(
                { err: error },
                "Deployment-state refresh listener threw",
              );
            }
          }
        })
        .catch(() => {});
    }, WATCH_REFRESH_DEBOUNCE_MS);
    this.watchRefreshDebounceTimer.unref?.();
  }
}

/** Runs a start again once what it had to wait for is there. */
async function startAfter(
  waitingFor: Promise<void>,
  start: () => Promise<StartedWorkload>,
): Promise<StartedWorkload> {
  let missing: Promise<void> | undefined = waitingFor;
  for (let attempt = 0; missing; attempt++) {
    // Something keeps removing what was just fetched, such as an image prune.
    if (attempt === MAX_WAITS_PER_START) {
      throw new Error("The server's image keeps disappearing before it starts");
    }
    await missing;
    ({ waitingFor: missing } = await start());
  }
  return {};
}

const MAX_WAITS_PER_START = 3;

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values));
}

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/**
 * Demand that arrived while a hard reset owned the deployment it needs.
 *
 * A {@link McpServerWakeError} so the demand lane keeps classifying it as the
 * retryable, not-the-caller's-fault failure it is, but with its own wording:
 * nothing about this is hibernation, and telling an agent its server is waking
 * from idle would send whoever reads that message looking in the wrong place.
 */
class McpServerHardResetInProgressError extends McpServerWakeError {
  constructor(serverName: string) {
    super(serverName);
    this.name = "McpServerHardResetInProgressError";
    this.message = `MCP server ${serverName} is being rebuilt by a hard reset of its deployment and is not serving yet; retry shortly.`;
  }
}
// SPDX-SnippetEnd

/**
 * Max concurrent per-server operations when fanning out over the whole
 * install base (startup reconcile, periodic state refresh). Each operation
 * makes several K8s API calls; unbounded fan-out trips the API server's
 * Priority & Fairness throttling (429s) on large installs.
 */
const K8S_API_FANOUT_CONCURRENCY = 5;

/** Lease scope serializing hard resets of one physical deployment across replicas. */
const HARD_RESET_LEASE_SCOPE = "mcp-hard-reset";
/** Bound pre-handle waiting to the same budget the route gives a running reset. */
const HARD_RESET_TRANSITION_ACQUIRE_TIMEOUT_MS = 20_000;

/**
 * How long a hard reset waits for its rebuilt deployment to actually serve
 * before reporting that it did not come up: 60 × 2 s = 2 minutes, the same
 * budget every other (re)deploy path allows, so a reset — which always pulls a
 * fresh image — is not the one action that gives up on a slow pull.
 *
 * It is the ONLY ready-wait a rebuild performs, including on a multitenant
 * catalog, whose recreate path is told to skip its own. So the worst case for
 * a whole reset is ~35 s of pod-termination grace plus these 2 minutes — far
 * longer than an HTTP request may be held open, which is why the route waits
 * only a bounded slice of it and reports an unfinished reset as unfinished.
 */
const HARD_RESET_READY_ATTEMPTS = 60;
const HARD_RESET_READY_INTERVAL_MS = 2_000;
/** Poll for durable markers left behind by a crashed reporting process. */
const HARD_RESET_STATUS_RECONCILE_INTERVAL_MS = 30_000;
/** Full reset budget plus room for restart-time image pulls and scheduling. */
const HARD_RESET_STATUS_RECOVERY_GRACE_MS = 5 * 60_000;

/** Coalesce watch-event bursts (rollouts emit many events) into one sweep. */
const WATCH_REFRESH_DEBOUNCE_MS = 1_000;
export default new McpServerRuntimeManager();

/**
 * Credentials bound to hosts stay with the server's egress sidecar: the
 * server's environment and Secret get placeholders, and the sidecar's bundle
 * the real values, each for the hosts its credential allows. An SSH key
 * stays there too, and the server gets its public key.
 *
 * @public — exported for testability
 */
export function holdCredentialsInSidecar(
  /** The Deployment's server: the install, or a multitenant catalog. */
  serverId: string,
  resolved: Awaited<ReturnType<typeof resolveMcpCredentials>>,
): {
  credentials: Record<string, string>;
  egressBundle: AgentRuntimeEgressBundle | null;
} {
  const credentials = { ...resolved.values };
  const hosts: NonNullable<AgentRuntimeEgressBundle["hosts"]> = [];
  for (const [key, binding] of Object.entries(resolved.hostBindings)) {
    const value = credentials[key];
    if (!value) continue;
    const placeholder = hostPlaceholder(key, serverId);
    credentials[key] = placeholder;
    hosts.push([placeholder, value, binding.hosts, binding.headers]);
  }
  const sshKeys = holdSshKeys(credentials, resolved.sshKeys);
  if (hosts.length === 0 && sshKeys.length === 0)
    return { credentials, egressBundle: null };
  const { ca } = resolveAgentRunEgress();
  return {
    credentials,
    egressBundle: {
      taskId: serverId,
      // An MCP server reaches the platform with its own credentials.
      replacements: [],
      hosts,
      ...(sshKeys.length ? { sshKeys } : {}),
      ...(ca ? { ca } : {}),
    },
  };
}
