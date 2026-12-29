import type * as k8s from "@kubernetes/client-node";
import { Watch } from "@kubernetes/client-node";
import config from "@/config";
import { getK8sCapabilitiesFromApi } from "@/k8s/capabilities";
import { retiredWorkloadNamespaces } from "@/k8s/retired-namespaces";
import {
  checkNamespaceDeployAccess,
  createK8sClients,
  isK8sNotFoundError,
  isKubeconfigFilePending,
  loadKubeConfig,
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  MCP_HIBERNATED_ANNOTATION,
  // SPDX-SnippetEnd
  namespaceAccessMessage,
  sanitizeLabelValue,
} from "@/k8s/shared";
import logger from "@/logging";
import {
  EnvironmentModel,
  InternalMcpCatalogModel,
  McpServerModel,
  OrganizationModel,
} from "@/models";
import type { K8sNetworkPolicyCapabilities, McpServer } from "@/types";
import { ensureEgressBaselineNetworkPolicy } from "./egress-baseline";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// oxlint-disable-next-line no-restricted-imports -- runtime-gated EE model import
import { McpImagePrepuller } from "./image-prepuller.ee";
// SPDX-SnippetEnd
import K8sDeployment, {
  fetchPlatformCredentials,
  fetchPlatformPodNodeSelector,
  fetchPlatformPodTolerations,
} from "./k8s-deployment";
import { constructManagedNetworkPolicyName } from "./network-policy";
import type { PlatformCredentials } from "./platform-credential-guard";
import type {
  BackendLoadOutcome,
  CatalogItem,
  CreateWorkloadParams,
  McpRuntimeBackend,
  McpRuntimeBackendHost,
  PlacementRows,
  StartedWorkload,
  WorkloadInstance,
  WorkloadLease,
  WorkloadTermination,
} from "./runtime-backend";
import { resolveRuntimeOwnerReferences } from "./runtime-owner";

type DockerRegistrySecretSummary = {
  name: string;
  registryServers: string[];
};

/** Runs local MCP servers as Kubernetes Deployments. */
export class KubernetesRuntimeBackend implements McpRuntimeBackend {
  private k8sApi?: k8s.CoreV1Api;
  private k8sAppsApi?: k8s.AppsV1Api;
  private k8sAuthApi?: k8s.AuthorizationV1Api;
  private k8sRbacApi?: k8s.RbacAuthorizationV1Api;
  private k8sNetworkingApi?: k8s.NetworkingV1Api;
  private k8sCustomObjectsApi?: k8s.CustomObjectsApi;
  private k8sAttach?: k8s.Attach;
  private k8sLog?: k8s.Log;
  private k8sExec?: k8s.Exec;
  private namespace: string = "default";
  // Retained for the watch streams (k8s.Watch takes the config, not a
  // generated API client).
  private kubeConfig?: k8s.KubeConfig;
  // Per-namespace in-flight ensure of the egress default-deny baseline, so
  // concurrent deploys share one call; cleared on connect() to re-assert on re-init.
  private egressBaselineByNamespace: Map<string, Promise<void>> = new Map();
  private capabilitiesByBatch = new WeakMap<
    PlacementRows,
    Promise<K8sNetworkPolicyCapabilities>
  >();
  // Periodic sweep of Failed/Evicted MCP pods (DiskPressure eviction cascades
  // can leave hundreds of Failed pod corpses that nothing else cleans up).
  private failedPodReapTimer?: NodeJS.Timeout;
  // Periodic removal of MCP server objects whose server row is gone.
  private orphanedServerSweepTimer?: NodeJS.Timeout;
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // Keeps every node's image cache warm so a hibernated deployment can wake
  // without the registry. Owns its own timers, gating and failure handling in
  // ./image-prepuller.ee; nothing here ever awaits it.
  private imagePrepuller?: McpImagePrepuller;
  // SPDX-SnippetEnd

  // === Watch streams ===
  // Event-driven state refresh: long-lived K8s watch streams on the pods and
  // deployments this runtime creates (label app=mcp-server) report changes to
  // the manager, so deployment states update when the cluster changes instead
  // of relying on a fixed-interval poll. Streams are keyed
  // `${namespace}|${kind}`.
  private deploymentStateWatchersStarted = false;
  private deploymentStateWatchersStopped = false;
  private watchedNamespaces = new Set<string>();
  private expectedWatchStreams = new Set<string>();
  private liveWatchStreams = new Set<string>();
  private watchStreamAborts = new Map<string, AbortController>();
  private watchStreamRestartTimers = new Map<string, NodeJS.Timeout>();
  private watchStreamFailureLogged = new Set<string>();

  // Set when the kubeconfig did not exist yet at load(); settled once
  // loadWhenAvailable() has loaded the clients, failed to, or given up.
  private clientsDeferred = false;
  private clientsSettled: Promise<void> = Promise.resolve();
  private settleClients: () => void = () => {};

  constructor(private readonly host: McpRuntimeBackendHost) {}

  get isReady(): boolean {
    return Boolean(this.clients);
  }

  get platformNamespace(): string {
    return process.env.POD_NAMESPACE || this.namespace;
  }

  load(): BackendLoadOutcome {
    // A kubeconfig that another process writes once its cluster answers (the
    // Docker quickstart's embedded KinD cluster) may not exist yet. The runtime
    // stays enabled, and loadWhenAvailable() waits for the file.
    if (isKubeconfigFilePending()) {
      this.clientsDeferred = true;
      this.clientsSettled = new Promise((resolve) => {
        this.settleClients = resolve;
      });
      return "pending";
    }
    return this.loadClients() ? "loaded" : "failed";
  }

  async loadWhenAvailable(
    isStopped: () => boolean,
  ): Promise<BackendLoadOutcome> {
    try {
      if (
        isKubeconfigFilePending() &&
        !(await this.waitForKubeconfigFile(isStopped))
      ) {
        return "stopped";
      }
      return this.loadClients() ? "loaded" : "failed";
    } finally {
      this.settleClients();
    }
  }

  /**
   * While the kubeconfig is still being written (the Docker quickstart starts
   * its cluster after the backend), waits for loadWhenAvailable() to load the clients
   * instead of failing a request that needs them. Gives up after
   * CLIENTS_WAIT_TIMEOUT_MS with an error that says why.
   */
  async waitUntilReady(): Promise<void> {
    if (!this.clientsDeferred || this.k8sApi) return;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), CLIENTS_WAIT_TIMEOUT_MS);
    });
    const outcome = await Promise.race([this.clientsSettled, timedOut]);
    clearTimeout(timer);
    if (outcome === "timeout" && !this.k8sApi) {
      throw new Error("Kubernetes is still starting. Try again in a minute.");
    }
  }

  async connect(): Promise<void> {
    const { coreApi } = this.requireClients();
    this.egressBaselineByNamespace.clear();
    logger.debug("Initializing Kubernetes MCP Server Runtime...");

    // Verify K8s connectivity
    await this.verifyK8sConnection();

    // Fetch the platform pod's nodeSelector and tolerations to inherit for MCP server deployments
    // This allows MCP servers to be scheduled on the same node pool as the platform
    await fetchPlatformPodNodeSelector(coreApi, this.platformNamespace);
    await fetchPlatformPodTolerations(coreApi, this.platformNamespace);
    await fetchPlatformCredentials(coreApi, this.platformNamespace);
  }

  /**
   * The platform's own service account, Secrets, and volume claims, which MCP
   * server deployment settings may not reference. Null when the runtime is
   * off or the platform pod cannot be read.
   */
  async getPlatformCredentials(): Promise<PlatformCredentials | null> {
    if (!this.k8sApi) return null;
    return fetchPlatformCredentials(this.k8sApi, this.platformNamespace);
  }

  async validateNamespace(namespaceName: string): Promise<void> {
    await this.waitUntilReady();
    if (!this.k8sAuthApi) {
      throw new Error("Kubernetes API client not initialized");
    }
    const result = await checkNamespaceDeployAccess(
      namespaceName,
      this.k8sAuthApi,
    );
    if (!result.ok) {
      throw new Error(namespaceAccessMessage(namespaceName, result.reason));
    }
  }

  resolvePlacement(
    catalogItem: CatalogItem | undefined,
    known?: PlacementRows,
  ): Promise<string> {
    return this.resolveNamespaceForCatalog(catalogItem, known);
  }

  async createWorkload({
    placement,
    known,
    ...params
  }: CreateWorkloadParams): Promise<K8sDeployment> {
    const clients = this.requireClients();
    return new K8sDeployment({
      ...params,
      k8sApi: clients.coreApi,
      k8sAppsApi: clients.appsApi,
      k8sRbacApi: this.k8sRbacApi,
      k8sNetworkingApi: clients.networkingApi,
      k8sCustomObjectsApi: clients.customObjectsApi,
      k8sAttach: clients.attach,
      k8sLog: clients.log,
      k8sExec: clients.exec,
      namespace: placement,
      networkPolicyCapabilities: await this.networkPolicyCapabilities(known),
    });
  }

  physicalKey(deployment: K8sDeployment): string {
    return `${deployment.k8sNamespace}/${deployment.k8sDeploymentName}`;
  }

  async startWorkload(
    deployment: K8sDeployment,
    {
      secretData,
      registryPasswords,
      catalogItem,
      lease,
    }: Parameters<McpRuntimeBackend["startWorkload"]>[1],
  ): Promise<StartedWorkload> {
    // Declarative prerequisites can span several API calls. Keep them out
    // of the DB row-lock transaction; ownership is rechecked between each
    // convergent phase, while destructive/final writes fence themselves.
    await this.ensureEgressBaseline(deployment);
    await lease.assertOwned();

    if (secretData && Object.keys(secretData).length > 0) {
      await deployment.createK8sSecret(secretData);
      logger.info(
        { deploymentName: deployment.k8sDeploymentName },
        "Created K8s Secret from secret manager",
      );
      await lease.assertOwned();
    }

    const imagePullSecrets = catalogItem?.localConfig?.imagePullSecrets;
    const generatedRegcredNames = await deployment.createDockerRegistrySecrets(
      registryPasswords,
      imagePullSecrets,
    );
    await lease.assertOwned();
    await deployment.startOrCreateDeployment(
      K8sDeployment.collectImagePullSecretNames(
        imagePullSecrets,
        generatedRegcredNames,
      ),
      {
        assertOwned: lease.assertOwned,
        runFencedMutation: lease.runFencedMutation,
      },
    );
    return {};
  }

  async applyNetworkPolicy(
    deployment: K8sDeployment,
    lease: WorkloadLease,
  ): Promise<void> {
    await this.ensureEgressBaseline(deployment);
    await lease.assertOwned();
    await lease.runFencedMutation(() => deployment.applyK8sNetworkPolicy());
  }

  async readInstance(
    deployment: K8sDeployment,
  ): Promise<WorkloadInstance | null> {
    const live = await deployment.readLiveDeployment();
    if (!live) return null;
    let recovered = (live.status?.availableReplicas ?? 0) > 0;
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    recovered ||=
      live.metadata?.annotations?.[MCP_HIBERNATED_ANNOTATION] === "true" &&
      (live.spec?.replicas ?? 0) === 0;
    // SPDX-SnippetEnd
    return {
      id: live.metadata?.uid,
      createdAt: live.metadata?.creationTimestamp,
      recovered,
    };
  }

  /**
   * Wait for the pods behind a just-deleted Deployment to actually disappear,
   * force-deleting the ones that outlive the grace window.
   *
   * A hard reset exists because the ordinary path is stuck, so it cannot assume
   * the cascade completes: a stuck finalizer or a container that ignores
   * SIGTERM keeps a pod — and its ports, volumes and Service endpoints — alive
   * indefinitely, and the rebuilt Deployment would come up alongside it.
   * `gracePeriodSeconds: 0` is the only escalation Kubernetes offers.
   */
  async awaitTermination(
    deployment: K8sDeployment,
    {
      selectorId: podSelectorServerId,
      mcpServerId,
      lease: { assertOwned, runFencedMutation },
    }: Parameters<McpRuntimeBackend["awaitTermination"]>[1],
  ): Promise<WorkloadTermination> {
    const namespace = deployment.k8sNamespace;
    const deploymentName = deployment.k8sDeploymentName;

    let stragglers: Array<{ name: string; uid: string }>;
    try {
      stragglers = await this.awaitPodsGone({
        namespace,
        podSelectorServerId,
        assertOwned,
      });
    } catch (error) {
      // Never claim a clean teardown after a failed pod read. Rebuilding while
      // an old pod may still match the Service selector creates split-brain.
      logger.warn(
        { err: error, mcpServerId, namespace, deploymentName },
        "Could not confirm MCP server pod termination during a hard reset",
      );
      return {
        outcome: "unverified",
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    if (stragglers.length === 0) {
      return { outcome: "terminated" };
    }

    logger.warn(
      {
        mcpServerId,
        namespace,
        deploymentName,
        pods: stragglers.map(({ name }) => name),
      },
      "MCP server pods outlived the hard-reset grace window; force-deleting them",
    );
    for (const { name: podName, uid } of stragglers) {
      try {
        if (!uid) {
          logger.warn(
            { podName, namespace },
            "Refusing to force-delete a pod without a UID precondition",
          );
          continue;
        }
        await runFencedMutation(async () => {
          await this.k8sApi?.deleteNamespacedPod({
            name: podName,
            namespace,
            gracePeriodSeconds: 0,
            body: { preconditions: { uid } },
          });
        });
      } catch (error) {
        // A pod that vanished between the list and the delete is the outcome
        // this call was asking for. Anything else — a 403, a 429, a 5xx —
        // means the pod may still be alive; the re-observation below is what
        // decides, so the failure is only logged here.
        if (isK8sNotFoundError(error)) {
          logger.debug(
            { err: error, podName, namespace },
            "A straggling MCP server pod vanished before its force-delete",
          );
        } else {
          logger.warn(
            { err: error, podName, namespace },
            "Force-delete of a straggling MCP server pod failed",
          );
        }
      }
    }

    // `gracePeriodSeconds: 0` is a request, not a fact — and some deletes may
    // have failed outright. Only an empty re-listing is evidence the teardown
    // is clean: a survivor here matches the rebuilt Deployment's reused
    // Service selector, and old and new pods would both take traffic while
    // the reset reports success.
    let remaining: Array<{ name: string; uid: string }>;
    try {
      remaining = await this.awaitPodsGone({
        namespace,
        podSelectorServerId,
        assertOwned,
      });
    } catch (error) {
      return {
        outcome: "unverified",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    if (remaining.length > 0) {
      return {
        outcome: "unverified",
        reason: `pods survived the force-delete: ${remaining
          .map(({ name }) => name)
          .join(", ")}`,
      };
    }
    return {
      outcome: "force-killed",
      pods: stragglers.map(({ name }) => name),
    };
  }

  /**
   * Every namespace local catalogs deploy into (platform + per-environment),
   * grouped by the selector identity label (server id single-tenant, catalog
   * id multitenant).
   */
  async listWorkloads(
    catalogItems: CatalogItem[],
  ): Promise<Map<string, Array<{ name: string; createdAt?: Date }>>> {
    if (!this.k8sAppsApi) {
      throw new Error("Kubernetes API client not initialized");
    }
    const workloads = new Map<
      string,
      Array<{ name: string; createdAt?: Date }>
    >();
    for (const namespace of await this.namespacesForLocalCatalogs(
      catalogItems,
    )) {
      const deployments = await this.k8sAppsApi.listNamespacedDeployment({
        namespace,
        labelSelector: "app=mcp-server",
      });
      for (const { metadata } of deployments.items) {
        const selectorId = metadata?.labels?.["mcp-server-id"];
        if (!selectorId || !metadata?.name) continue;
        const group = workloads.get(selectorId) ?? [];
        group.push({
          name: metadata.name,
          createdAt: metadata.creationTimestamp,
        });
        workloads.set(selectorId, group);
      }
    }
    return workloads;
  }

  startMaintenance(installedServers: McpServer[]): void {
    // Fire-and-forget: backfill team-id labels on existing regcred secrets
    this.backfillRegcredTeamLabels(installedServers).catch((err) => {
      logger.warn(
        { err },
        "Failed to backfill team-id labels on regcred secrets",
      );
    });

    this.cleanupOrphanedDeployments(installedServers).catch((err) => {
      logger.warn({ err }, "Failed to cleanup orphaned MCP deployments");
    });

    this.startFailedPodReaper();
    this.startOrphanedServerSweeper();
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    const { coreApi, appsApi } = this.requireClients();
    this.imagePrepuller = new McpImagePrepuller({
      coreApi,
      appsApi,
      rbacApi: this.k8sRbacApi,
      namespace: this.namespace,
      platformNamespace: this.platformNamespace,
    });
    this.imagePrepuller.start();
    // SPDX-SnippetEnd
  }

  stopMaintenance(): void {
    if (this.failedPodReapTimer) {
      clearInterval(this.failedPodReapTimer);
      this.failedPodReapTimer = undefined;
    }
    if (this.orphanedServerSweepTimer) {
      clearInterval(this.orphanedServerSweepTimer);
      this.orphanedServerSweepTimer = undefined;
    }
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    this.imagePrepuller?.stop();
    this.imagePrepuller = undefined;
    // SPDX-SnippetEnd
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  /**
   * A rollout that pulls fresh does so only on the node the pod lands on;
   * every other node's pre-pull cache still holds the old digest, and a later
   * reschedule under `IfNotPresent` would happily run it.
   */
  noteImageRefreshed(image: string | undefined): void {
    this.imagePrepuller?.noteImageRefreshed(image);
  }

  /** The fleet may run different images now. Debounced and never awaited. */
  noteImagesChanged(): void {
    this.imagePrepuller?.requestReconcile();
  }
  // SPDX-SnippetEnd

  get watchStarted(): boolean {
    return this.deploymentStateWatchersStarted;
  }

  /** False on e.g. missing `watch` RBAC or connectivity loss. */
  get isWatching(): boolean {
    if (!this.deploymentStateWatchersStarted) return false;
    if (this.expectedWatchStreams.size === 0) return false;
    for (const key of this.expectedWatchStreams) {
      if (!this.liveWatchStreams.has(key)) return false;
    }
    return true;
  }

  /**
   * Open watch streams for every namespace the runtime currently deploys
   * into. Later namespaces (a server installed into a new environment) are
   * picked up via watch().
   */
  startWatching(loaded: Iterable<K8sDeployment>): void {
    if (!this.kubeConfig) return;
    this.deploymentStateWatchersStarted = true;
    this.deploymentStateWatchersStopped = false;

    const namespaces = new Set<string>([this.namespace]);
    for (const deployment of loaded) {
      namespaces.add(deployment.k8sNamespace);
    }
    for (const namespace of namespaces) {
      this.watchNamespaceForStateChanges(namespace);
    }
  }

  watch(deployment: K8sDeployment): void {
    const namespace = deployment.k8sNamespace;
    if (
      !this.deploymentStateWatchersStarted ||
      this.deploymentStateWatchersStopped ||
      this.watchedNamespaces.has(namespace)
    ) {
      return;
    }
    this.watchNamespaceForStateChanges(namespace);
  }

  stopWatching(): void {
    this.deploymentStateWatchersStopped = true;
    this.deploymentStateWatchersStarted = false;
    for (const timer of this.watchStreamRestartTimers.values()) {
      clearTimeout(timer);
    }
    this.watchStreamRestartTimers.clear();
    for (const controller of this.watchStreamAborts.values()) {
      try {
        controller.abort();
      } catch {
        // stream already gone
      }
    }
    this.watchStreamAborts.clear();
    this.liveWatchStreams.clear();
    this.expectedWatchStreams.clear();
    this.watchedNamespaces.clear();
    this.watchStreamFailureLogged.clear();
  }

  logsCommand({
    mcpServerId,
    workload: deployment,
    lines,
    follow,
  }: {
    mcpServerId: string;
    workload: K8sDeployment | undefined;
    lines: number;
    follow: boolean;
  }): string {
    const ns = deployment?.k8sNamespace ?? this.namespace;
    // The catalog-stable deployment name works for shared servers too: the
    // per-row mcp-server-id label only matches the first caller's pod.
    const target = deployment?.k8sDeploymentName
      ? `deployment/${deployment.k8sDeploymentName}`
      : `-l mcp-server-id=${sanitizeLabelValue(mcpServerId)}`;
    return `kubectl logs -n ${ns} ${target} --tail=${lines}${follow ? " -f" : ""}`;
  }

  describeCommand({
    mcpServerId,
    workload: deployment,
  }: {
    mcpServerId: string;
    workload: K8sDeployment | undefined;
  }): string {
    const ns = deployment?.k8sNamespace ?? this.namespace;
    if (deployment?.k8sDeploymentName) {
      return `kubectl describe deployment -n ${ns} ${deployment.k8sDeploymentName}`;
    }
    return `kubectl describe pods -n ${ns} -l mcp-server-id=${sanitizeLabelValue(mcpServerId)}`;
  }

  execCommand({
    mcpServerId,
    workload: deployment,
  }: {
    mcpServerId: string;
    workload: K8sDeployment | undefined;
  }): string {
    const ns = deployment?.k8sNamespace ?? this.namespace;
    const sanitizedId = sanitizeLabelValue(mcpServerId);
    return `kubectl exec -it -n ${ns} $(kubectl get pods -n ${ns} -l mcp-server-id=${sanitizedId} -o jsonpath='{.items[0].metadata.name}') -c mcp-server -- /bin/sh`;
  }

  /**
   * List Archestra-managed docker-registry secrets in the namespace.
   * Filters by `app=mcp-server,type=regcred` labels to exclude pre-existing secrets.
   * For non-admin users, further filters by `team-id` label matching the user's team IDs.
   *
   * Returns empty array when called without options to prevent accidental unscoped access.
   */
  async listDockerRegistrySecrets(options?: {
    isAdmin?: boolean;
    teamIds?: string[];
  }): Promise<DockerRegistrySecretSummary[]> {
    if (!this.k8sApi) {
      return [];
    }

    // Default to restrictive: require explicit isAdmin or teamIds
    if (!options?.isAdmin && !options?.teamIds) {
      return [];
    }

    try {
      const secrets = await this.k8sApi.listNamespacedSecret({
        namespace: this.namespace,
        fieldSelector: "type=kubernetes.io/dockerconfigjson",
        labelSelector: "app=mcp-server,type=regcred",
      });

      let filtered = secrets.items;

      // For non-admin users, filter by team-id label
      if (!options.isAdmin && options.teamIds) {
        const teamIdSet = new Set(options.teamIds);
        filtered = filtered.filter((s) => {
          const teamId = s.metadata?.labels?.["team-id"];
          return teamId != null && teamIdSet.has(teamId);
        });
      }

      return filtered
        .map((s) => ({
          name: s.metadata?.name ?? "",
          registryServers: getDockerConfigRegistryServers(s),
        }))
        .filter((s) => s.name.length > 0);
    } catch (error) {
      logger.warn(
        { err: error },
        "Failed to list docker-registry secrets in namespace",
      );
      return [];
    }
  }

  /** The clients a workload needs, or undefined when any is missing. */
  private get clients() {
    const {
      k8sApi: coreApi,
      k8sAppsApi: appsApi,
      k8sNetworkingApi: networkingApi,
      k8sCustomObjectsApi: customObjectsApi,
      k8sAttach: attach,
      k8sLog: log,
      k8sExec: exec,
    } = this;
    return coreApi &&
      appsApi &&
      networkingApi &&
      customObjectsApi &&
      attach &&
      log &&
      exec
      ? {
          coreApi,
          appsApi,
          networkingApi,
          customObjectsApi,
          attach,
          log,
          exec,
        }
      : undefined;
  }

  private requireClients() {
    const { clients } = this;
    if (!clients) throw new Error("Kubernetes API client not initialized");
    return clients;
  }

  /**
   * Builds the Kubernetes clients from the configured kubeconfig. Returns
   * false on failure; the runtime then stays disabled.
   */
  private loadClients(): boolean {
    try {
      const { kubeConfig, namespace } = loadKubeConfig();
      const clients = createK8sClients(kubeConfig, namespace);

      this.kubeConfig = kubeConfig;
      this.k8sApi = clients.coreApi;
      this.k8sAppsApi = clients.appsApi;
      this.k8sAuthApi = clients.authApi;
      this.k8sRbacApi = clients.rbacApi;
      this.k8sNetworkingApi = clients.networkingApi;
      this.k8sCustomObjectsApi = clients.customObjectsApi;
      this.k8sAttach = clients.attach;
      this.k8sExec = clients.exec;
      this.k8sLog = clients.log;
      this.namespace = clients.namespace;
      return true;
    } catch (error) {
      if (config.orchestrator.kubernetesEnabled !== false) {
        logger.error({ err: error }, "Failed to load Kubernetes config");
      } else {
        logger.info(
          "Kubernetes orchestrator is disabled (ARCHESTRA_ORCHESTRATOR_ENABLED=false)",
        );
      }
      this.k8sApi = undefined;
      this.k8sAppsApi = undefined;
      this.k8sAuthApi = undefined;
      this.k8sRbacApi = undefined;
      this.k8sNetworkingApi = undefined;
      this.k8sCustomObjectsApi = undefined;
      this.k8sAttach = undefined;
      this.k8sLog = undefined;
      this.namespace = "";
      return false; // graceful fallback: the runtime stays disabled
    }
  }

  /**
   * Waits until the configured kubeconfig file exists, at most
   * KUBECONFIG_WAIT_TIMEOUT_MS. Returns false when the runtime is stopped
   * meanwhile.
   */
  private async waitForKubeconfigFile(
    isStopped: () => boolean,
  ): Promise<boolean> {
    logger.info(
      { kubeconfig: config.orchestrator.kubernetes.kubeconfig },
      "Waiting for the Kubernetes config; the MCP Server Runtime starts when it exists",
    );
    const deadline = Date.now() + KUBECONFIG_WAIT_TIMEOUT_MS;
    while (isKubeconfigFilePending() && Date.now() < deadline) {
      if (isStopped()) return false;
      await new Promise((resolve) =>
        setTimeout(resolve, KUBECONFIG_WAIT_POLL_MS),
      );
    }
    return !isStopped();
  }

  /**
   * Verify that we can connect to Kubernetes
   */
  private async verifyK8sConnection(): Promise<void> {
    if (!this.k8sApi) {
      throw new Error("Kubernetes API client not initialized");
    }

    try {
      logger.debug(`Verifying K8s connection to namespace: ${this.namespace}`);

      // Try to list pods in the namespace to verify K8s API connectivity
      await this.k8sApi.listNamespacedPod({ namespace: this.namespace });

      logger.info("K8s connection verified successfully");
    } catch (error: unknown) {
      const errorMsg = error instanceof Error ? error.message : "Unknown error";
      logger.error(`Failed to connect to Kubernetes: ${errorMsg}`);
      throw new Error(errorMsg);
    }
  }

  /**
   * A server's policy and its namespace's default-deny baseline must be written
   * in the same policy dialect, so one reading serves all workloads of a batch.
   */
  private async networkPolicyCapabilities(
    batch: PlacementRows | undefined,
  ): Promise<K8sNetworkPolicyCapabilities> {
    if (!batch) return this.readNetworkPolicyCapabilities();
    let reading = this.capabilitiesByBatch.get(batch);
    if (!reading) {
      reading = this.readNetworkPolicyCapabilities();
      this.capabilitiesByBatch.set(batch, reading);
    }
    return reading;
  }

  private async readNetworkPolicyCapabilities(): Promise<K8sNetworkPolicyCapabilities> {
    // Where the chart's enforcement probe left its verdict. Threading it
    // through keeps the policies this runtime applies and the capabilities the
    // UI reports based on the same answer about the same cluster.
    const { coreApi, customObjectsApi } = this.requireClients();
    const capabilities = await getK8sCapabilitiesFromApi(customObjectsApi, {
      coreApi,
      namespace: this.namespace,
    });
    return capabilities.networkPolicy;
  }

  private async ensureEgressBaseline(deployment: K8sDeployment): Promise<void> {
    const namespace = deployment.k8sNamespace;
    // The deployment's own reading: a fresh one could name another dialect.
    const capabilities =
      deployment.networkPolicyCapabilities ??
      (await this.networkPolicyCapabilities(undefined));
    let ensured = this.egressBaselineByNamespace.get(namespace);
    if (!ensured) {
      const networkingApi = this.k8sNetworkingApi;
      const customObjectsApi = this.k8sCustomObjectsApi;
      if (!networkingApi || !customObjectsApi) return Promise.resolve();
      const ownerReferences = this.k8sRbacApi
        ? await resolveRuntimeOwnerReferences(this.k8sRbacApi, namespace).catch(
            () => undefined,
          )
        : undefined;
      ensured = ensureEgressBaselineNetworkPolicy({
        networkingApi,
        customObjectsApi,
        namespace,
        capabilities,
        ownerReferences,
      }).then((succeeded) => {
        // Don't cache a failed attempt as done — drop it so the next deploy in
        // this namespace retries rather than leaving pods without the baseline.
        if (!succeeded) this.egressBaselineByNamespace.delete(namespace);
      });
      this.egressBaselineByNamespace.set(namespace, ensured);
    }
    return ensured;
  }

  private async resolveNamespaceForCatalog(
    catalogItem: CatalogItem | undefined,
    cache?: PlacementRows,
  ): Promise<string> {
    if (!catalogItem) return this.namespace;
    if (!catalogItem.environmentId) {
      // Default-environment catalog (environment_id = NULL): its namespace
      // lives on the organization row, not in `environments`.
      const organization = catalogItem.organizationId
        ? (cache?.organizationsById.get(catalogItem.organizationId) ??
          (await OrganizationModel.getById(catalogItem.organizationId)))
        : await OrganizationModel.getFirst();
      return organization?.defaultEnvironmentNamespace ?? this.namespace;
    }
    const env =
      cache?.environmentsById.get(catalogItem.environmentId) ??
      (await EnvironmentModel.findById(catalogItem.environmentId));
    return env?.namespace ?? this.namespace;
  }

  private async namespacesForLocalCatalogs(
    localCatalogItems: CatalogItem[],
  ): Promise<string[]> {
    const namespaces = new Set<string>([this.namespace]);
    for (const catalog of localCatalogItems) {
      if (!catalog) continue;
      namespaces.add(await this.resolveNamespaceForCatalog(catalog));
    }
    return [...namespaces];
  }

  private async namespacesForInstalledLocalServers(
    installedServers: McpServer[],
    getCatalog: (
      catalogId: string | null | undefined,
    ) => Promise<CatalogItem | null>,
  ): Promise<string[]> {
    const namespaces = new Set<string>([this.namespace]);
    for (const server of installedServers) {
      const catalog = await getCatalog(server.catalogId);
      if (catalog?.serverType !== "local") continue;
      namespaces.add(await this.resolveNamespaceForCatalog(catalog));
    }
    return [...namespaces];
  }

  private watchNamespaceForStateChanges(namespace: string): void {
    this.watchedNamespaces.add(namespace);
    for (const kind of ["pods", "deployments"] as const) {
      this.expectedWatchStreams.add(watchStreamKey(namespace, kind));
      void this.openWatchStream(namespace, kind);
    }
  }

  private async openWatchStream(
    namespace: string,
    kind: WatchStreamKind,
  ): Promise<void> {
    if (!this.kubeConfig || this.deploymentStateWatchersStopped) return;
    const key = watchStreamKey(namespace, kind);
    const path =
      kind === "pods"
        ? `/api/v1/namespaces/${namespace}/pods`
        : `/apis/apps/v1/namespaces/${namespace}/deployments`;
    try {
      const watch = new Watch(this.kubeConfig);
      const controller = await watch.watch(
        path,
        // Only objects this runtime creates — every MCP deployment and pod
        // carries app=mcp-server.
        { labelSelector: "app=mcp-server", allowWatchBookmarks: true },
        (phase) => {
          if (phase === "BOOKMARK") return;
          this.host.onWorkloadsChanged();
        },
        (err) => this.onWatchStreamClosed(namespace, kind, err),
      );
      if (this.deploymentStateWatchersStopped) {
        controller.abort();
        return;
      }
      this.watchStreamAborts.set(key, controller);
      this.liveWatchStreams.add(key);
      this.watchStreamFailureLogged.delete(key);
      // The stream may have (re)opened after missing events — resync once.
      this.host.onWorkloadsChanged();
    } catch (error) {
      this.onWatchStreamClosed(namespace, kind, error);
    }
  }

  private onWatchStreamClosed(
    namespace: string,
    kind: WatchStreamKind,
    error: unknown,
  ): void {
    const key = watchStreamKey(namespace, kind);
    this.liveWatchStreams.delete(key);
    this.watchStreamAborts.delete(key);
    if (this.deploymentStateWatchersStopped) return;

    // The API server routinely closes watch streams (timeouts, resource
    // version expiry) — that's a debug-level reopen, not a problem. Real
    // errors (missing `watch` RBAC, connectivity) get one warn per outage;
    // pollers fall back to their fast interval while the stream is down.
    if (error && !this.watchStreamFailureLogged.has(key)) {
      this.watchStreamFailureLogged.add(key);
      logger.warn(
        { err: error, namespace, kind },
        "MCP deployment-state watch stream failed; falling back to polling until it reopens",
      );
    } else {
      logger.debug(
        { namespace, kind },
        "MCP deployment-state watch stream closed; reopening",
      );
    }

    if (this.watchStreamRestartTimers.has(key)) return;
    const timer = setTimeout(
      () => {
        this.watchStreamRestartTimers.delete(key);
        void this.openWatchStream(namespace, kind);
      },
      WATCH_STREAM_RECONNECT_DELAY_MS +
        Math.floor(Math.random() * WATCH_STREAM_RECONNECT_JITTER_MS),
    );
    timer.unref?.();
    this.watchStreamRestartTimers.set(key, timer);
  }

  /** Poll until no pods remain for the deployment; returns those still there. */
  private async awaitPodsGone(params: {
    namespace: string;
    podSelectorServerId: string;
    assertOwned: () => Promise<void>;
  }): Promise<Array<{ name: string; uid: string }>> {
    let remaining = await this.listPodsForDeployment(params);
    for (
      let attempt = 0;
      remaining.length > 0 && attempt < HARD_RESET_POD_GRACE_ATTEMPTS;
      attempt++
    ) {
      await new Promise((resolve) =>
        setTimeout(resolve, HARD_RESET_POD_POLL_INTERVAL_MS),
      );
      remaining = await this.listPodsForDeployment(params);
    }
    return remaining;
  }

  private async listPodsForDeployment(params: {
    namespace: string;
    podSelectorServerId: string;
    assertOwned: () => Promise<void>;
  }): Promise<Array<{ name: string; uid: string }>> {
    if (!this.k8sApi) return [];
    const { namespace, podSelectorServerId, assertOwned } = params;
    await assertOwned();
    const pods = await this.k8sApi.listNamespacedPod({
      namespace,
      // The pod selector of exactly one Deployment, and the same selector every
      // other pod lookup in this runtime uses. These names are handed to a
      // `gracePeriodSeconds: 0` delete, so a match must be an identity, never a
      // resemblance: two Deployments whose names share a prefix ("notion" and
      // "notion-eu") are different servers, and one's reset must not kill the
      // other's live pods.
      labelSelector: `app=mcp-server,mcp-server-id=${sanitizeLabelValue(
        podSelectorServerId,
      )}`,
    });
    await assertOwned();
    return pods.items
      .map((pod) => ({
        name: pod.metadata?.name ?? "",
        uid: pod.metadata?.uid ?? "",
      }))
      .filter(({ name }) => name.length > 0);
  }

  /**
   * Backfill `team-id` labels on existing regcred secrets that were created
   * before this label was introduced. Uses the installed servers list to map
   * mcp-server-id → teamId.
   */
  private async backfillRegcredTeamLabels(
    installedServers: McpServer[],
  ): Promise<void> {
    if (!this.k8sApi) return;

    const serverIdToTeamId = new Map<string, string>();
    for (const server of installedServers) {
      if (server.teamId) {
        serverIdToTeamId.set(server.id, server.teamId);
      }
    }

    if (serverIdToTeamId.size === 0) return;

    try {
      const secrets = await this.k8sApi.listNamespacedSecret({
        namespace: this.namespace,
        labelSelector: "app=mcp-server,type=regcred",
        fieldSelector: "type=kubernetes.io/dockerconfigjson",
      });

      for (const secret of secrets.items) {
        const labels = secret.metadata?.labels;
        if (!labels || labels["team-id"]) continue; // already has team-id

        const serverId = labels["mcp-server-id"];
        if (!serverId) continue;

        const teamId = serverIdToTeamId.get(serverId);
        if (!teamId) continue;

        const secretName = secret.metadata?.name;
        if (!secretName) continue;

        try {
          await this.k8sApi.patchNamespacedSecret({
            name: secretName,
            namespace: this.namespace,
            body: {
              metadata: {
                labels: {
                  "team-id": sanitizeLabelValue(teamId),
                },
              },
            },
          });
          logger.info(
            { secretName, teamId },
            "Backfilled team-id label on regcred secret",
          );
        } catch (patchError) {
          logger.warn(
            { err: patchError, secretName },
            "Failed to backfill team-id label on regcred secret",
          );
        }
      }
    } catch (error) {
      logger.warn(
        { err: error },
        "Failed to list secrets for team-id backfill",
      );
    }
  }

  private async cleanupOrphanedDeployments(
    installedServers: McpServer[],
  ): Promise<void> {
    if (!this.k8sApi || !this.k8sAppsApi) return;

    const serverById = new Map<string, McpServer>();
    for (const server of installedServers) {
      serverById.set(server.id, server);
    }

    const catalogCache = new Map<
      string,
      Awaited<ReturnType<typeof InternalMcpCatalogModel.findById>>
    >();
    const getCatalog = async (catalogId: string | null | undefined) => {
      if (!catalogId) return null;
      if (catalogCache.has(catalogId)) {
        return catalogCache.get(catalogId) ?? null;
      }
      const catalog = await InternalMcpCatalogModel.findById(catalogId);
      catalogCache.set(catalogId, catalog);
      return catalog;
    };

    try {
      const namespaces = await this.namespacesForInstalledLocalServers(
        installedServers,
        getCatalog,
      );

      for (const deploymentNamespace of namespaces) {
        const deployments = await this.k8sAppsApi.listNamespacedDeployment({
          namespace: deploymentNamespace,
          labelSelector: "app=mcp-server",
        });

        for (const deployment of deployments.items) {
          const labels = deployment.metadata?.labels;
          const deploymentName = deployment.metadata?.name;
          if (!labels || !deploymentName) continue;

          const serverId = labels["mcp-server-id"];
          if (!serverId) continue;

          const server = serverById.get(serverId);
          if (!server) continue;

          const catalog = await getCatalog(server.catalogId);

          // Relocation sweep: the deployment lives in a namespace the catalog
          // no longer resolves to (e.g. an upgrade taught the resolver about
          // the default environment's namespace, or a namespace change landed
          // while the platform was down). The startup startServer pass has
          // already (re)created the deployment in the resolved namespace, so
          // this copy is a stale duplicate — tear it down fully (deployment,
          // service, secrets, network policy) in its own namespace.
          const expectedNamespace =
            await this.resolveNamespaceForCatalog(catalog);
          if (deploymentNamespace !== expectedNamespace) {
            logger.info(
              {
                deploymentName,
                serverId,
                deploymentNamespace,
                expectedNamespace,
              },
              "Removing MCP deployment left behind in a stale namespace",
            );
            try {
              // Full teardown (deployment, service, secrets, network policy)
              // of the row's constructed-name resources in the stale namespace.
              await this.host.removeFromPlacement(
                server.id,
                deploymentNamespace,
              );
              // The live object can carry a diverged (legacy) name the
              // constructed-name teardown above missed. In a non-resolved
              // namespace ANY deployment labeled with this server id is stale
              // by definition, so deleting by its live name is safe.
              if (
                deploymentName !==
                K8sDeployment.constructDeploymentName(server, catalog)
              ) {
                await this.k8sAppsApi.deleteNamespacedDeployment({
                  name: deploymentName,
                  namespace: deploymentNamespace,
                });
                await this.k8sApi
                  .deleteNamespacedService({
                    name: `${deploymentName}-service`,
                    namespace: deploymentNamespace,
                  })
                  .catch(() => {});
              }
            } catch (err) {
              logger.warn(
                { err, deploymentName, deploymentNamespace },
                "Failed to remove MCP deployment from stale namespace",
              );
            }
            continue;
          }

          // Only ever compare against a FROZEN name. The adopt pass runs
          // before this sweep and freezes every local single-tenant row, so
          // NULL here means the expected name can't be proven — never delete
          // on a recomputed guess.
          if (!server.deploymentName) continue;

          const expectedName = K8sDeployment.constructDeploymentName(
            server,
            catalog,
          );

          if (deploymentName === expectedName) continue;

          logger.info(
            { deploymentName, expectedName, serverId, deploymentNamespace },
            "Deleting orphaned MCP deployment with stale name",
          );

          try {
            await this.k8sAppsApi.deleteNamespacedDeployment({
              name: deploymentName,
              namespace: deploymentNamespace,
            });
          } catch (err) {
            logger.warn(
              { err, deploymentName, deploymentNamespace },
              "Failed to delete orphaned MCP deployment",
            );
          }

          try {
            await this.k8sApi.deleteNamespacedService({
              name: `${deploymentName}-service`,
              namespace: deploymentNamespace,
            });
          } catch (err) {
            logger.debug(
              { err, deploymentName, deploymentNamespace },
              "No orphaned service to delete (or already gone)",
            );
          }
        }
      }
    } catch (error) {
      logger.warn({ err: error }, "Failed to sweep orphaned MCP deployments");
    }
  }

  private startOrphanedServerSweeper(): void {
    if (this.orphanedServerSweepTimer) {
      clearInterval(this.orphanedServerSweepTimer);
    }
    const sweep = () => {
      this.removeObjectsOfMissingServers().catch((err) => {
        logger.warn(
          { err },
          "Failed to sweep MCP deployments whose server no longer exists",
        );
      });
    };
    sweep();
    this.orphanedServerSweepTimer = setInterval(
      sweep,
      ORPHANED_SERVER_SWEEP_INTERVAL_MS,
    );
    this.orphanedServerSweepTimer.unref?.();
  }

  /**
   * Remove MCP server objects (Deployment, Service, Secrets, NetworkPolicy)
   * whose server has no live row: the server was deleted, or never finished
   * being created, and the Kubernetes delete failed or was skipped. Nothing
   * else manages them, so they would keep running with old credentials
   * mounted.
   *
   * Only this install's objects are touched: each carries an ownerReference
   * to the release's runtime owner Role in its namespace, so another install
   * sharing the namespace keeps its servers. Without that Role nothing proves
   * ownership and the sweep does nothing. A grace period leaves servers that
   * are still being created alone.
   */
  private async removeObjectsOfMissingServers(): Promise<void> {
    const { k8sAppsApi, k8sRbacApi } = this;
    if (!k8sAppsApi || !k8sRbacApi) return;
    if (!config.orchestrator.kubernetes.runtimeOwnerRoleName) return;

    // Every server in a retired namespace runs again where it moved to.
    const retired = new Set(retiredWorkloadNamespaces());
    const namespaces = uniqueStrings([
      this.namespace,
      ...config.orchestrator.kubernetes.environmentNamespaces,
      ...retired,
    ]);
    for (const namespace of namespaces) {
      const isRetired = retired.has(namespace);
      try {
        const ownerUid = (
          await resolveRuntimeOwnerReferences(k8sRbacApi, namespace).catch(
            () => undefined,
          )
        )?.[0]?.uid;
        if (!ownerUid) continue;
        const ownedBy = (object: k8s.KubernetesObject) =>
          object.metadata?.ownerReferences?.some(
            (owner) => owner.uid === ownerUid,
          ) ?? false;

        const createdBefore = Date.now() - ORPHANED_SERVER_GRACE_MS;
        const deployments = (
          await k8sAppsApi.listNamespacedDeployment({
            namespace,
            labelSelector: "app=mcp-server",
          })
        ).items.filter((deployment) => {
          const createdAt = deployment.metadata?.creationTimestamp;
          return (
            Boolean(deployment.metadata?.labels?.["mcp-server-id"]) &&
            ownedBy(deployment) &&
            (isRetired ||
              (createdAt !== undefined &&
                new Date(createdAt).getTime() < createdBefore))
          );
        });
        const serverIds = deployments.map(
          (deployment) =>
            deployment.metadata?.labels?.["mcp-server-id"] as string,
        );
        const missing = isRetired
          ? new Set(serverIds)
          : await this.findMissingServerIds(serverIds);
        for (const deployment of deployments) {
          const serverId = deployment.metadata?.labels?.[
            "mcp-server-id"
          ] as string;
          if (!missing.has(serverId)) continue;
          await this.removeObjectsOfMissingServer({
            namespace,
            deployment,
            serverId,
            ownedBy,
            reason: isRetired ? "retired-namespace" : "missing-server",
          });
        }
      } catch (err) {
        logger.warn(
          { err, namespace },
          "Failed to sweep MCP deployments whose server no longer exists",
        );
      }
    }
  }

  /**
   * The ids in `ids` with neither a live MCP server row nor a catalog item.
   * A multitenant catalog's shared deployment is labeled with the catalog id.
   */
  private async findMissingServerIds(ids: string[]): Promise<Set<string>> {
    const unique = uniqueStrings(ids);
    if (unique.length === 0) return new Set();
    const live = new Set(
      (await McpServerModel.findByIdsBasic(unique)).map((server) => server.id),
    );
    const missing = new Set<string>();
    for (const id of unique) {
      if (live.has(id)) continue;
      if (await InternalMcpCatalogModel.findById(id)) continue;
      missing.add(id);
    }
    return missing;
  }

  private async removeObjectsOfMissingServer(params: {
    namespace: string;
    deployment: k8s.V1Deployment;
    serverId: string;
    ownedBy: (object: k8s.KubernetesObject) => boolean;
    reason: "missing-server" | "retired-namespace";
  }): Promise<void> {
    const { k8sApi, k8sAppsApi, k8sNetworkingApi } = this;
    if (!k8sApi || !k8sAppsApi) return;
    const { namespace, deployment, serverId, ownedBy } = params;
    const deploymentName = deployment.metadata?.name as string;
    const ignoreNotFound = (error: unknown) => {
      if (!isK8sNotFoundError(error)) throw error;
    };
    logger.info(
      {
        namespace,
        deploymentName,
        serverId,
        createdAt: deployment.metadata?.creationTimestamp,
      },
      params.reason === "retired-namespace"
        ? "Deleting MCP deployment left in a retired workload namespace"
        : "Deleting MCP deployment whose server no longer exists",
    );
    // The uid precondition keeps a deployment recreated under the same name
    // since the list from being deleted.
    await k8sAppsApi
      .deleteNamespacedDeployment({
        name: deploymentName,
        namespace,
        body: { preconditions: { uid: deployment.metadata?.uid } },
      })
      .catch(ignoreNotFound);

    const selector = `mcp-server-id=${sanitizeLabelValue(serverId)}`;
    const services = await k8sApi.listNamespacedService({
      namespace,
      labelSelector: `app=mcp-server,${selector}`,
    });
    for (const service of services.items.filter(ownedBy)) {
      await k8sApi
        .deleteNamespacedService({
          name: service.metadata?.name as string,
          namespace,
        })
        .catch(ignoreNotFound);
    }
    // The server's own Secret and its registry pull Secrets.
    const secrets = await k8sApi.listNamespacedSecret({
      namespace,
      labelSelector: selector,
    });
    for (const secret of secrets.items.filter(ownedBy)) {
      await k8sApi
        .deleteNamespacedSecret({
          name: secret.metadata?.name as string,
          namespace,
        })
        .catch(ignoreNotFound);
    }
    if (k8sNetworkingApi) {
      const policyName = constructManagedNetworkPolicyName(deploymentName);
      const policy = await k8sNetworkingApi
        .readNamespacedNetworkPolicy({ name: policyName, namespace })
        .catch((error) => {
          ignoreNotFound(error);
          return null;
        });
      if (policy && ownedBy(policy)) {
        await k8sNetworkingApi
          .deleteNamespacedNetworkPolicy({ name: policyName, namespace })
          .catch(ignoreNotFound);
      }
    }
  }

  /**
   * Start the periodic sweep of Failed/Evicted MCP server pods.
   *
   * A node under DiskPressure evicts MCP pods and then rejects their
   * replacements, leaving a `Failed` pod corpse behind on every attempt.
   * Nothing in Kubernetes cleans these up for Deployment-owned pods, so a
   * single transient DiskPressure event can accumulate hundreds of dead pods.
   * This reaper deletes Failed pods carrying the `app=mcp-server` label in
   * every namespace the platform deploys MCP servers into.
   */
  private startFailedPodReaper(): void {
    if (this.failedPodReapTimer) {
      clearInterval(this.failedPodReapTimer);
      this.failedPodReapTimer = undefined;
    }

    const intervalSeconds = config.orchestrator.failedPodReapIntervalSeconds;
    if (intervalSeconds <= 0) {
      logger.info("Failed MCP pod reaper is disabled");
      return;
    }

    const sweep = () => {
      this.reapFailedMcpPods().catch((err) => {
        logger.warn({ err }, "Failed to reap Failed/Evicted MCP pods");
      });
    };

    // Sweep once at startup to clear any backlog, then periodically.
    sweep();
    this.failedPodReapTimer = setInterval(sweep, intervalSeconds * 1000);
    // Don't keep the process alive just for the reaper
    this.failedPodReapTimer.unref?.();
  }

  private async reapFailedMcpPods(): Promise<void> {
    if (!this.k8sApi) return;

    const namespaces = uniqueStrings([
      this.namespace,
      ...config.orchestrator.kubernetes.environmentNamespaces,
    ]);

    for (const namespace of namespaces) {
      try {
        const pods = await this.k8sApi.listNamespacedPod({
          namespace,
          labelSelector: "app=mcp-server",
          fieldSelector: "status.phase=Failed",
        });

        let deletedCount = 0;
        for (const pod of pods.items) {
          const podName = pod.metadata?.name;
          if (!podName) continue;

          try {
            await this.k8sApi.deleteNamespacedPod({
              name: podName,
              namespace,
            });
            deletedCount++;
          } catch (err) {
            logger.debug(
              { err, podName, namespace },
              "Failed to delete Failed MCP pod (may already be gone)",
            );
          }
        }

        if (deletedCount > 0) {
          logger.info(
            { namespace, deletedCount },
            "Reaped Failed/Evicted MCP server pods",
          );
        }
      } catch (err) {
        logger.warn(
          { err, namespace },
          "Failed to list Failed MCP pods for reaping",
        );
      }
    }
  }
}

// =============================================================================
// Internal helpers
// =============================================================================

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values));
}

function getDockerConfigRegistryServers(secret: k8s.V1Secret): string[] {
  const encodedDockerConfig = secret.data?.[".dockerconfigjson"];
  if (!encodedDockerConfig) {
    return [];
  }

  try {
    const dockerConfig = JSON.parse(
      Buffer.from(encodedDockerConfig, "base64").toString("utf8"),
    );
    if (
      !dockerConfig ||
      typeof dockerConfig !== "object" ||
      !("auths" in dockerConfig) ||
      !dockerConfig.auths ||
      typeof dockerConfig.auths !== "object" ||
      Array.isArray(dockerConfig.auths)
    ) {
      return [];
    }

    return Object.keys(dockerConfig.auths).sort((a, b) => a.localeCompare(b));
  } catch (error) {
    logger.warn({ err: error }, "Failed to parse docker-registry secret data");
    return [];
  }
}

/**
 * How long a hard reset lets a deleted Deployment's pods terminate on their own
 * before escalating to `gracePeriodSeconds: 0`. Sized just past Kubernetes'
 * 30 s default termination grace period, so an orderly shutdown is never
 * force-killed and a hung one is not waited on much longer than that.
 */
const HARD_RESET_POD_GRACE_ATTEMPTS = 35;
const HARD_RESET_POD_POLL_INTERVAL_MS = 1_000;
type WatchStreamKind = "pods" | "deployments";

function watchStreamKey(namespace: string, kind: WatchStreamKind): string {
  return `${namespace}|${kind}`;
}

// How often MCP objects of deleted servers are removed, and how old a
// deployment must be before its missing row counts (creation in flight).
const ORPHANED_SERVER_SWEEP_INTERVAL_MS = 10 * 60_000;
const ORPHANED_SERVER_GRACE_MS = 30 * 60_000;
/** Reopen delay after a watch stream closes (routine or error). */
const WATCH_STREAM_RECONNECT_DELAY_MS = 15_000;
const WATCH_STREAM_RECONNECT_JITTER_MS = 5_000;

// Long enough for the quickstart to create its KinD cluster on a slow machine.
const KUBECONFIG_WAIT_TIMEOUT_MS = 10 * 60_000;
const KUBECONFIG_WAIT_POLL_MS = 500;
// How long a request that needs Kubernetes waits for a cluster still starting.
const CLIENTS_WAIT_TIMEOUT_MS = 2 * 60_000;
