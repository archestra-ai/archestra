import type * as k8s from "@kubernetes/client-node";
import { PatchStrategy, setHeaderOptions } from "@kubernetes/client-node";
import config from "@/config";
import { getK8sCapabilities } from "@/k8s/capabilities";
import { clusterDnsResolver } from "@/k8s/cluster-dns";
import { clusterIpFamilyResolver } from "@/k8s/cluster-ip-families";
import { constructManagedNetworkPolicyName } from "@/k8s/mcp-server-runtime/network-policy";
import { resolveRuntimeOwnerReferences } from "@/k8s/mcp-server-runtime/runtime-owner";
import { retiredWorkloadNamespaces } from "@/k8s/retired-namespaces";
import {
  createK8sClients,
  getK8sNamespace,
  isK8sConfigured,
  isK8sNotFoundError,
  isKubeconfigFilePending,
  loadKubeConfig,
} from "@/k8s/shared";
import logger from "@/logging";
import { AgentModel, EnvironmentModel, OrganizationModel } from "@/models";
import { podSandboxBackend } from "@/sandbox-runtime/pod-backend";
import type { EnvironmentTarget } from "@/sandbox-runtime/types";
import { resolveEffectiveNetworkPolicy } from "@/services/environments/network-policy";
import {
  type Environment,
  KubernetesNamespaceSchema,
  type NetworkPolicy,
} from "@/types";
import { uuidv5 } from "@/utils/uuid";
import {
  buildSandboxEgressPolicies,
  buildSandboxIngressPolicy,
  CODE_SANDBOX_POD_LABELS,
  type SandboxEgressPolicyObject,
  sandboxTargetResourceName,
  sandboxTargetPodLabels,
  sandboxPolicyMarkerName,
} from "./network-policy";

type PolicyKind = SandboxEgressPolicyObject["kind"];
const ALL_POLICY_KINDS: PolicyKind[] = [
  "NetworkPolicy",
  "CiliumNetworkPolicy",
  "FQDNNetworkPolicy",
  "ApplicationNetworkPolicy",
];

/**
 * The minimal identity + policy inputs of one sandbox target. An environment
 * (keyed by the environment id, carrying its own network policy) and an
 * organization's default (keyed by a derived id, no override so the org
 * default applies) both reduce to this.
 */
interface EngineReconcileTarget {
  engineId: string;
  organizationId: string;
  namespace: string;
  networkPolicyOverride: NetworkPolicy | null;
  /** Set for an agent's own engine; it wins over every other policy. */
  agentNetworkPolicy?: NetworkPolicy | null;
}

/**
 * An agent with its own egress policy, and the namespace its engine runs in
 * (its bound environment's, or the organization default when unbound).
 */
interface AgentEngineTarget {
  id: string;
  organizationId: string;
  networkPolicy: NetworkPolicy;
  namespace: string | null;
}

/**
 * All an organization's default engine needs: which organization it belongs to
 * and where it runs. Its egress policy is read per engine, so a full row (with
 * the logos and favicons an engine never looks at) is never fetched for this.
 */
interface OrganizationDefaultEngineTarget {
  id: string;
  defaultEnvironmentNamespace: string | null;
}

/** How long the Docker quickstart's backend waits for its cluster. */
const KUBECONFIG_WAIT_TIMEOUT_MS = 10 * 60_000;
// Label names live clusters already carry: renaming them would orphan every
// policy and marker applied before.
const OWNER_LABEL = "archestra.io/dagger-runtime-owner";
const ORGANIZATION_LABEL = "archestra.io/dagger-organization";

/**
 * Applies each code sandbox target's egress NetworkPolicy (reusing the MCP
 * network-policy builders) and keeps its warm pool. A target is an
 * Environment, an organization's default, or an Agent with its own policy;
 * every sandbox pod of a target carries the labels its policy selects, so the
 * sandbox inherits the target's network access — same machinery as MCP.
 *
 * Targets are reconciled eagerly (on startup and on every policy change), so
 * a sandbox never waits for its policy.
 */
class CodeSandboxManager {
  /**
   * The sandbox target for an environment, or undefined when k8s isn't
   * configured. Its policy is applied by `reconcile*`.
   */
  environmentTargetForEnvironment(
    environment: Environment,
  ): EnvironmentTarget | undefined {
    if (!isK8sConfigured()) return undefined;
    return {
      environmentId: environment.id,
      namespace: this.engineNamespace(environment.namespace),
    };
  }

  /**
   * The sandbox target for an organization's default: where an agent with no
   * environment runs. Its id is derived from the org id, so it is a stable
   * UUID; its policy is applied by `reconcileOrganizationDefault`.
   */
  organizationDefaultTarget(
    organization: OrganizationDefaultEngineTarget,
  ): EnvironmentTarget | undefined {
    if (!isK8sConfigured()) return undefined;
    return {
      environmentId: deriveOrgEngineId(organization.id),
      namespace: this.engineNamespace(organization.defaultEnvironmentNamespace),
    };
  }

  /**
   * The isolation target for an agent's own engine — the runtime an agent with
   * its own network policy routes to, wherever it is bound. The id is derived
   * from the agent id so it never collides with an environment's engine or an
   * organization's default engine; the engine is provisioned by
   * `reconcileAgent`.
   */
  agentTarget(agent: {
    id: string;
    namespace: string | null | undefined;
  }): EnvironmentTarget | undefined {
    if (!isK8sConfigured()) return undefined;
    return {
      environmentId: deriveAgentEngineId(agent.id),
      namespace: this.engineNamespace(agent.namespace),
    };
  }

  /**
   * Provision every environment's engine and every organization's default
   * engine on startup, so an agent never routes to a pod that was never created
   * (the create/update paths only cover rows touched after boot). Best-effort;
   * never throws.
   */
  async reconcileAll(): Promise<void> {
    if (!this.isEnabled()) return;
    // Only the Docker quickstart starts before its kubeconfig exists: its
    // cluster comes up beside the backend. Sandboxes start once it is there.
    const deadline = Date.now() + KUBECONFIG_WAIT_TIMEOUT_MS;
    while (isKubeconfigFilePending()) {
      if (Date.now() >= deadline) {
        logger.warn(
          "[CodeSandbox] the Kubernetes config never appeared; code sandboxes are unavailable",
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    let environments: Environment[];
    try {
      environments = await EnvironmentModel.listAll();
    } catch (error) {
      logger.error(
        { err: error },
        "[CodeSandbox] startup reconcile: failed to list environments",
      );
      return;
    }
    for (const environment of environments) {
      try {
        await this.reconcileEnvironment(environment);
      } catch (error) {
        logger.error(
          { err: error, environmentId: environment.id },
          "[CodeSandbox] startup reconcile failed for environment",
        );
      }
    }

    let organizations: OrganizationDefaultEngineTarget[];
    try {
      organizations = await OrganizationModel.listDefaultEngineTargets();
    } catch (error) {
      logger.error(
        { err: error },
        "[CodeSandbox] startup reconcile: failed to list organizations",
      );
      return;
    }
    for (const organization of organizations) {
      try {
        await this.reconcileOrganizationDefault(organization);
      } catch (error) {
        logger.error(
          { err: error, organizationId: organization.id },
          "[CodeSandbox] startup reconcile failed for organization default",
        );
      }
    }
    await this.reconcileAgentEngines({});
    await this.cleanupOrphanedEngines();
  }

  /**
   * Provision (or update) every engine for one organization — its environments
   * and its default engine. Best-effort per item.
   */
  async reconcileAllForOrganization(organizationId: string): Promise<void> {
    if (!this.isEnabled()) return;
    const environments =
      await EnvironmentModel.listForOrganization(organizationId);
    for (const environment of environments) {
      try {
        await this.reconcileEnvironment(environment);
      } catch (error) {
        logger.error(
          { err: error, environmentId: environment.id },
          "[CodeSandbox] failed to reconcile environment engine",
        );
      }
    }
    const organization =
      await OrganizationModel.getDefaultEngineTarget(organizationId);
    if (!organization) return;
    try {
      await this.reconcileOrganizationDefault(organization);
    } catch (error) {
      logger.error(
        { err: error, organizationId },
        "[CodeSandbox] failed to reconcile organization default engine",
      );
    }
    await this.reconcileAgentEngines({ organizationId });
  }

  /**
   * Provision (or move) the engines of every agent with its own policy that
   * matches the filter — e.g. the agents bound to an environment whose
   * namespace changed, or an organization's unbound agents after its default
   * namespace changed. Best-effort per agent; never throws.
   */
  async reconcileAgentEngines(filter: {
    organizationId?: string;
    environmentId?: string;
  }): Promise<void> {
    if (!this.isEnabled()) return;
    let agents: AgentEngineTarget[];
    try {
      agents = await AgentModel.listNetworkPolicyEngineTargets(filter);
    } catch (error) {
      logger.error(
        { err: error, ...filter },
        "[CodeSandbox] failed to list agents with their own network policy",
      );
      return;
    }
    for (const agent of agents) {
      try {
        await this.reconcileAgent(agent.id);
      } catch (error) {
        logger.error(
          { err: error, agentId: agent.id },
          "[CodeSandbox] failed to reconcile agent engine",
        );
      }
    }
  }

  /**
   * Converge one agent's own engine on its current row: provision it (with the
   * agent's egress policy) in the namespace it should run in, and remove it from
   * every other managed namespace. An agent that was deleted, or whose policy
   * was cleared to inherit its environment's, ends with no engine at all. Call
   * after any change to an agent's network policy or environment binding.
   */
  async reconcileAgent(agentId: string): Promise<void> {
    if (!this.isEnabled()) return;
    const [current] = await AgentModel.listNetworkPolicyEngineTargets({
      agentId,
    });
    const engineId = deriveAgentEngineId(agentId);
    let desiredNamespace: string | null = null;
    if (current) {
      desiredNamespace = this.engineNamespace(current.namespace);
      try {
        await this.reconcileEngine({
          engineId,
          organizationId: current.organizationId,
          namespace: desiredNamespace,
          networkPolicyOverride: null,
          agentNetworkPolicy: current.networkPolicy,
        });
      } finally {
        // As for environments: a concurrent clear, move or delete wins even
        // when an in-flight Kubernetes create finishes after its teardown.
        const [latest] = await AgentModel.listNetworkPolicyEngineTargets({
          agentId,
        });
        desiredNamespace = latest
          ? this.engineNamespace(latest.namespace)
          : null;
      }
    }
    for (const namespace of this.managedNamespaces()) {
      if (namespace === desiredNamespace) continue;
      await this.teardownEngine(engineId, namespace);
    }
  }

  /** Apply (or update) one environment's egress policy and warm pool. */
  async reconcileEnvironment(environment: Environment): Promise<void> {
    if (!this.isEnabled()) return;
    // A startup/update snapshot may already have been deleted by another pod.
    // Re-read before provisioning AND after its final mutation: deletion wins
    // even when an in-flight Kubernetes create finishes after teardown.
    const current = await EnvironmentModel.findByIdForOrganization(
      environment.id,
      environment.organizationId,
    );
    if (!current) return;
    const namespace = this.engineNamespace(current.namespace);
    try {
      await this.reconcileEngine({
        engineId: current.id,
        organizationId: current.organizationId,
        namespace,
        networkPolicyOverride: current.networkPolicy,
      });
    } finally {
      const latest = await EnvironmentModel.findByIdForOrganization(
        current.id,
        current.organizationId,
      );
      if (!latest || this.engineNamespace(latest.namespace) !== namespace) {
        await this.teardownEngine(current.id, namespace);
      }
    }
  }

  /**
   * Only prune an engine we can attribute to this installation. UUID-shaped
   * names alone are insufficient in a namespace shared by multiple releases.
   * Legacy resources require a successful environment audit snapshot in THIS
   * database. Without that evidence they are left for operator review.
   */
  private async cleanupOrphanedEngines(): Promise<void> {
    for (const namespace of this.managedNamespaces()) {
      try {
        const { kubeConfig } = loadKubeConfig();
        const clients = createK8sClients(kubeConfig, namespace);
        const owner = (
          await resolveRuntimeOwnerReferences(clients.rbacApi, namespace)
        )?.[0]?.uid;
        const candidates = new Map<
          string,
          { owned: boolean; foreign: boolean; organizationIds: Set<string> }
        >();
        const add = (
          metadata: k8s.V1ObjectMeta | undefined,
          pattern: RegExp,
        ) => {
          const id = metadata?.name?.match(pattern)?.[1];
          if (!id) return;
          const record = candidates.get(id) ?? {
            owned: false,
            foreign: false,
            organizationIds: new Set<string>(),
          };
          const resourceOwner = metadata?.labels?.[OWNER_LABEL];
          if (resourceOwner) {
            if (resourceOwner === owner) record.owned = true;
            else record.foreign = true;
          }
          const organization = metadata?.labels?.[ORGANIZATION_LABEL];
          if (organization) record.organizationIds.add(organization);
          candidates.set(id, record);
        };
        const uuid =
          "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
        const list = async <T extends { metadata?: k8s.V1ObjectMeta }>(
          fetch: (
            continuation?: string,
          ) => Promise<{ items: T[]; metadata?: k8s.V1ListMeta }>,
          pattern: RegExp,
        ) => {
          let continuation: string | undefined;
          do {
            const page = await fetch(continuation);
            for (const resource of page.items) add(resource.metadata, pattern);
            continuation = page.metadata?._continue;
          } while (continuation);
        };
        await list(
          (continuation) =>
            clients.appsApi.listNamespacedStatefulSet({
              namespace,
              labelSelector: "app=dagger-engine",
              limit: 200,
              _continue: continuation,
            }),
          new RegExp(`^dagger-engine-${uuid}$`),
        );
        await list(
          (continuation) =>
            clients.coreApi.listNamespacedConfigMap({
              namespace,
              labelSelector: "app=dagger-engine",
              limit: 200,
              _continue: continuation,
            }),
          new RegExp(`^dagger-engine-${uuid}-config$`),
        );
        // A target with only pod sandboxes leaves its policy marker.
        await list(
          (continuation) =>
            clients.coreApi.listNamespacedConfigMap({
              namespace,
              labelSelector: ORGANIZATION_LABEL,
              limit: 200,
              _continue: continuation,
            }),
          new RegExp(`^code-sandbox-policy-${uuid}$`),
        );
        // Old volumeClaimTemplates had no labels. The exact cache claim name
        // is only a candidate; owner/audit evidence is still required below.
        await list(
          (continuation) =>
            clients.coreApi.listNamespacedPersistentVolumeClaim({
              namespace,
              limit: 200,
              _continue: continuation,
            }),
          new RegExp(`^varlib-dagger-engine-${uuid}-0$`),
        );

        const history = await EnvironmentModel.findHistoricalNamespaces([
          ...candidates.keys(),
        ]);
        // Read after Kubernetes enumeration so a newly-created organization's
        // default engine cannot be mistaken for a deleted Environment.
        const defaults = await OrganizationModel.listDefaultEngineTargets();
        const defaultIds = new Set(
          defaults.map((org) => deriveOrgEngineId(org.id)),
        );
        // A default engine is kept only in its organization's engine
        // namespace; a copy left where it ran before is torn down.
        const defaultEngineNamespaces = new Map(
          defaults.map((org) => [
            deriveOrgEngineId(org.id),
            this.engineNamespace(org.defaultEnvironmentNamespace),
          ]),
        );
        // Likewise read after enumeration: an agent engine is kept only in the
        // namespace its agent currently runs in. One whose agent was deleted,
        // cleared its policy, or moved is an orphan like any other.
        const agentEngineNamespaces = new Map(
          (await AgentModel.listNetworkPolicyEngineTargets()).map((agent) => [
            deriveAgentEngineId(agent.id),
            this.engineNamespace(agent.namespace),
          ]),
        );
        for (const [id, candidate] of candidates) {
          if (candidate.foreign) continue;
          if (defaultEngineNamespaces.get(id) === namespace) continue;
          if (agentEngineNamespaces.get(id) === namespace) continue;
          // An explicitly shared external runtime-owner Role is not a database
          // identity. Require the resource's organization to exist here too.
          if (
            [...candidate.organizationIds].some((org) => !defaultIds.has(org))
          )
            continue;
          const historicalOwner = history.some(
            (record) =>
              record.id === id &&
              ((record.hasBeforeNamespace &&
                this.engineNamespace(record.beforeNamespace) === namespace) ||
                (record.hasAfterNamespace &&
                  this.engineNamespace(record.afterNamespace) === namespace)),
          );
          const owned =
            candidate.organizationIds.size > 0 && (!owner || candidate.owned);
          if (!owned && !historicalOwner) continue;
          const current = await EnvironmentModel.findById(id);
          if (current && this.engineNamespace(current.namespace) === namespace)
            continue;
          await this.teardownEngine(id, namespace);
        }
      } catch (err) {
        // Failed list/DB/ownership reads never become an empty desired set.
        logger.warn(
          { err, namespace },
          "[CodeSandbox] orphan cleanup failed; will retry on next startup",
        );
      }
    }
  }

  /**
   * Provision (or update) an organization's default engine — the runtime for
   * agents with no environment. It carries no policy override, so the org's
   * `defaultNetworkPolicy` (or unrestricted, when unset) governs its egress.
   */
  async reconcileOrganizationDefault(
    organization: OrganizationDefaultEngineTarget,
  ): Promise<void> {
    if (!this.isEnabled()) return;
    await this.reconcileEngine({
      engineId: deriveOrgEngineId(organization.id),
      organizationId: organization.id,
      namespace: this.engineNamespace(organization.defaultEnvironmentNamespace),
      networkPolicyOverride: null,
    });
  }

  /**
   * Remove the org default's sandboxes and policy from a namespace it no
   * longer lives in. `reconcileOrganizationDefault` sets it up in the org's
   * current namespace but leaves the previous one; without this a default
   * namespace change strands its pods and policy in the old namespace. Call
   * after reconciling the new one, with the pre-change namespace. Best-effort
   * and idempotent.
   */
  async teardownOrganizationDefaultEngine(
    organization: OrganizationDefaultEngineTarget,
    previousNamespace: string | null | undefined,
  ): Promise<void> {
    if (!this.isEnabled()) return;
    const from = this.engineNamespace(previousNamespace);
    const to = this.engineNamespace(organization.defaultEnvironmentNamespace);
    // Both resolve to the same namespace (e.g. the old value was invalid and
    // fell back to the release namespace, same as the new), so the engine never
    // moved — tearing `from` down would delete the engine just reconciled.
    if (from === to) return;
    await this.teardownEngine(deriveOrgEngineId(organization.id), from);
  }

  /**
   * Remove an environment's sandboxes and policy when the environment is
   * removed. Best-effort and idempotent.
   */
  async teardownEnvironmentEngine(environment: Environment): Promise<void> {
    if (!this.isEnabled()) return;
    await this.teardownEngine(
      environment.id,
      this.engineNamespace(environment.namespace),
    );
  }

  // Remove one engine's StatefulSet, its cache PVC (the volumeClaimTemplate is
  // Retain, so deleting the StatefulSet alone would strand it — safe to drop
  // here since the build cache is rebuildable and the engine has left this
  // namespace), ConfigMap, and every managed egress policy kind. Each delete is
  // idempotent: an already-absent object is not an error.
  private async teardownEngine(
    engineId: string,
    namespace: string,
  ): Promise<void> {
    const { kubeConfig } = loadKubeConfig();
    const clients = createK8sClients(kubeConfig, namespace);
    const name = sandboxTargetResourceName(engineId);

    podSandboxBackend.forget({ environmentId: engineId, namespace });
    // Pod sandboxes go first: with the marker gone no new one can start, and
    // the running ones must end before their egress policy is removed below.
    const markerRemoved = await this.deleteIfPresent(
      "ConfigMap",
      namespace,
      sandboxPolicyMarkerName(engineId),
      () =>
        clients.coreApi.deleteNamespacedConfigMap({
          name: sandboxPolicyMarkerName(engineId),
          namespace,
        }),
    );
    if (!markerRemoved) return;
    const sandboxPodSelector = Object.entries({
      ...sandboxTargetPodLabels(engineId),
      ...CODE_SANDBOX_POD_LABELS,
    })
      .map(([key, value]) => `${key}=${value}`)
      .join(",");
    const sandboxPodsRemoved = await this.deleteIfPresent(
      "Pod",
      namespace,
      `sandboxes of ${engineId}`,
      async () => {
        // The chart's Role grants delete on pods, not deletecollection.
        const pods = await clients.coreApi.listNamespacedPod({
          namespace,
          labelSelector: sandboxPodSelector,
        });
        for (const pod of pods.items) {
          const podName = pod.metadata?.name;
          if (!podName) continue;
          try {
            await clients.coreApi.deleteNamespacedPod({
              name: podName,
              namespace,
              gracePeriodSeconds: 0,
            });
          } catch (error) {
            if (!isK8sNotFoundError(error)) throw error;
          }
        }
      },
    );
    if (!sandboxPodsRemoved) return;
    // DELETE acknowledges termination, not pod exit: a sandbox command may
    // still run, so its egress policy stays until its pod is gone.
    const sandboxDeadline = Date.now() + 35_000;
    while (
      (
        await clients.coreApi.listNamespacedPod({
          namespace,
          labelSelector: sandboxPodSelector,
        })
      ).items.length > 0
    ) {
      if (Date.now() >= sandboxDeadline) {
        logger.warn(
          { engineId, namespace },
          "[CodeSandbox] sandbox pods still terminating; retaining their egress policy for the next startup",
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    const workloadRemoved = await this.deleteIfPresent(
      "StatefulSet",
      namespace,
      name,
      () =>
        clients.appsApi.deleteNamespacedStatefulSet({
          name,
          namespace,
          propagationPolicy: "Foreground",
        }),
    );
    // Keep storage, config and egress protection intact if the workload could
    // not be removed. A later reconciliation retries from the remaining objects.
    if (!workloadRemoved) return;
    // DELETE acknowledges termination, not pod exit. Foreground deletion keeps
    // the StatefulSet until its pods exit. Preserve protection until then.
    const terminationDeadline = Date.now() + 35_000;
    while (true) {
      try {
        await clients.appsApi.readNamespacedStatefulSet({ name, namespace });
      } catch (err) {
        if (!isK8sNotFoundError(err)) throw err;
        break;
      }
      if (Date.now() >= terminationDeadline) {
        logger.warn(
          { engineId, namespace },
          "[CodeSandbox] engine termination still pending; retaining resources for next startup",
        );
        return;
      }
      // A bounded wait for this deletion, not a recurring orphan-sweep job.
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const cacheRemoved = await this.deleteIfPresent(
      "PersistentVolumeClaim",
      namespace,
      `varlib-${name}-0`,
      () =>
        clients.coreApi.deleteNamespacedPersistentVolumeClaim({
          name: `varlib-${name}-0`,
          namespace,
        }),
    );
    if (!cacheRemoved) return;
    const policiesRemoved = await this.pruneStalePolicies(
      clients,
      namespace,
      constructManagedNetworkPolicyName(name),
      new Set(),
    );
    if (!policiesRemoved) return;
    // Keep the owned ConfigMap as a durable retry marker until everything else
    // is gone, including an old cache PVC that has no ownership labels.
    await this.deleteIfPresent(
      "ConfigMap",
      namespace,
      engineConfigMapName(engineId),
      () =>
        clients.coreApi.deleteNamespacedConfigMap({
          name: engineConfigMapName(engineId),
          namespace,
        }),
    );
  }

  // Returns true when the object is gone (deleted now, or already absent),
  // false when the delete failed and it may still exist.
  private async deleteIfPresent(
    kind: string,
    namespace: string,
    name: string,
    del: () => Promise<unknown>,
  ): Promise<boolean> {
    try {
      await del();
      return true;
    } catch (error) {
      if (isK8sNotFoundError(error)) {
        return true;
      }
      logger.warn(
        { err: error, namespace, name, kind },
        "[CodeSandbox] failed to delete engine resource on teardown",
      );
      return false;
    }
  }

  /**
   * Removes a Dagger engine a v1.5 install ran for this target, with its config
   * and cache volume: nothing routes to it any more.
   */
  private async removeLegacyEngine(
    clients: ReturnType<typeof createK8sClients>,
    engineId: string,
    namespace: string,
  ): Promise<void> {
    const name = sandboxTargetResourceName(engineId);
    await this.deleteIfPresent("StatefulSet", namespace, name, () =>
      clients.appsApi.deleteNamespacedStatefulSet({
        name,
        namespace,
        propagationPolicy: "Foreground",
      }),
    );
    await this.deleteIfPresent(
      "ConfigMap",
      namespace,
      engineConfigMapName(engineId),
      () =>
        clients.coreApi.deleteNamespacedConfigMap({
          name: engineConfigMapName(engineId),
          namespace,
        }),
    );
    await this.deleteIfPresent(
      "PersistentVolumeClaim",
      namespace,
      `varlib-${name}-0`,
      () =>
        clients.coreApi.deleteNamespacedPersistentVolumeClaim({
          name: `varlib-${name}-0`,
          namespace,
        }),
    );
  }

  private async reconcileEngine(target: EngineReconcileTarget): Promise<void> {
    const { engineId, namespace } = target;
    const { kubeConfig } = loadKubeConfig();
    const clients = createK8sClients(kubeConfig, namespace);
    const owner = (
      await resolveRuntimeOwnerReferences(clients.rbacApi, namespace)
    )?.[0]?.uid;
    const ownershipLabels: Record<string, string> = {
      [ORGANIZATION_LABEL]: deriveOrgEngineId(target.organizationId),
      ...(owner ? { [OWNER_LABEL]: owner } : {}),
    };

    // Before the engine exists, so it is never reachable over the pod network.
    await this.applyNetworkPolicy(
      clients.networkingApi,
      namespace,
      buildSandboxIngressPolicy(owner ? { [OWNER_LABEL]: owner } : {}),
    );
    await this.removeLegacyEngine(clients, engineId, namespace);

    const effectivePolicy = await this.resolveEngineEffectivePolicy(target);
    const capabilities = (await getK8sCapabilities()).networkPolicy;
    const clusterDnsIps = await clusterDnsResolver.getClusterDnsIps(
      clients.coreApi,
    );
    const policies = buildSandboxEgressPolicies({
      environmentId: engineId,
      effectivePolicy,
      capabilities,
      clusterDnsIps,
      additionalDeniedCidrs: config.codeRuntime.additionalDeniedCidrs,
      clusterIpFamilies: await clusterIpFamilyResolver.getIpFamilies({
        coreApi: clients.coreApi,
        namespace,
        clusterDnsIps,
      }),
    });
    const policyName = constructManagedNetworkPolicyName(
      sandboxTargetResourceName(engineId),
    );
    // Delete any managed policy kind no longer desired (e.g. the policy was
    // relaxed to unrestricted → empty list → drop the restrictive policy; or the
    // cluster's provider changed) so a stale object can't keep governing the pod.
    const desiredKinds = new Set(policies.map((p) => p.kind));
    await this.pruneStalePolicies(clients, namespace, policyName, desiredKinds);
    await this.applyEgressPolicies(clients, namespace, policies);
    // Last, so its presence means every policy above is in place.
    await this.applySandboxPolicyMarker(
      clients.coreApi,
      engineId,
      namespace,
      ownershipLabels,
    );
    podSandboxBackend.prewarm({ environmentId: engineId, namespace });

    logger.info(
      {
        engineId,
        organizationId: target.organizationId,
        namespace,
        egressMode: effectivePolicy.policy?.egressMode ?? "none",
        policies: policies.map((p) => p.kind),
      },
      "[CodeSandbox] reconciled engine",
    );
  }

  private isEnabled(): boolean {
    return config.skillsSandbox.enabled && isK8sConfigured();
  }

  // Every namespace an engine may be provisioned in: the dedicated engine
  // namespace, the release namespace and the declared environment namespaces
  // (see `engineNamespace`). Engines found anywhere but their resolved
  // namespace are torn down, which is how turning on the dedicated namespace
  // moves them out of the MCP namespaces.
  private managedNamespaces(): Set<string> {
    return new Set([
      ...(config.codeRuntime.namespace ? [config.codeRuntime.namespace] : []),
      getK8sNamespace(),
      ...config.orchestrator.kubernetes.environmentNamespaces,
      // Never an engine's namespace, so every engine there is torn down.
      ...retiredWorkloadNamespaces(),
    ]);
  }

  // Mirrors the MCP runtime's resolution (the configured namespace, else the
  // release namespace), so an engine only ever lands where the chart already
  // grants RBAC: a declared `environmentNamespaces` namespace or the release
  // namespace. No namespace is created at runtime.
  //
  // A stored namespace can predate the RFC1123 validation on the write path, and
  // an invalid one would fail every Kubernetes create, breaking every sandbox
  // run for that org. Fall back to the
  // release namespace — the behaviour those installs already had — rather than
  // wedging them. Provisioning and routing both resolve through here, so they
  // cannot disagree about where the engine lives.
  //
  // ARCHESTRA_CODE_RUNTIME_K8S_NAMESPACE takes every sandbox, whatever its
  // Environment's namespace. Each Environment keeps its own egress policy
  // there.
  private engineNamespace(namespace: string | null | undefined): string {
    if (config.codeRuntime.namespace) return config.codeRuntime.namespace;
    const trimmed = namespace?.trim();
    if (!trimmed) return getK8sNamespace();
    if (!KubernetesNamespaceSchema.safeParse(trimmed).success) {
      logger.warn(
        { namespace: trimmed },
        "[CodeSandbox] stored namespace is not a valid Kubernetes namespace; using the release namespace",
      );
      return getK8sNamespace();
    }
    return trimmed;
  }

  // Threads the org default so a target that carries no override still locks
  // down the engine when the organization sets a restricted default policy —
  // parity with the MCP server runtime. Without it, such a target resolves to
  // the unrestricted built-in policy and the sandbox egresses freely.
  private async resolveEngineEffectivePolicy(target: EngineReconcileTarget) {
    const defaultNetworkPolicy =
      await OrganizationModel.getDefaultNetworkPolicy(target.organizationId);
    return resolveEffectiveNetworkPolicy({
      organizationId: target.organizationId,
      agentNetworkPolicy: target.agentNetworkPolicy,
      environmentId: target.engineId,
      environmentNetworkPolicy: target.networkPolicyOverride,
      defaultNetworkPolicy,
    });
  }

  private async applySandboxPolicyMarker(
    coreApi: k8s.CoreV1Api,
    engineId: string,
    namespace: string,
    ownershipLabels: Record<string, string>,
  ): Promise<void> {
    const name = sandboxPolicyMarkerName(engineId);
    const body: k8s.V1ConfigMap = {
      metadata: { name, namespace, labels: ownershipLabels },
      data: {},
    };
    try {
      await coreApi.createNamespacedConfigMap({ namespace, body });
    } catch (error) {
      if (!isConflict(error)) throw error;
    }
  }

  private async applyEgressPolicies(
    clients: ReturnType<typeof createK8sClients>,
    namespace: string,
    policies: SandboxEgressPolicyObject[],
  ): Promise<void> {
    for (const policy of policies) {
      if (policy.kind === "NetworkPolicy") {
        await this.applyNetworkPolicy(
          clients.networkingApi,
          namespace,
          policy.object,
        );
      } else {
        await this.applyCustomPolicy(
          clients.customObjectsApi,
          namespace,
          policy,
        );
      }
    }
  }

  private async pruneStalePolicies(
    clients: ReturnType<typeof createK8sClients>,
    namespace: string,
    policyName: string,
    desiredKinds: Set<PolicyKind>,
  ): Promise<boolean> {
    let removed = true;
    for (const kind of ALL_POLICY_KINDS) {
      if (desiredKinds.has(kind)) continue;
      try {
        if (kind === "NetworkPolicy") {
          await clients.networkingApi.deleteNamespacedNetworkPolicy({
            name: policyName,
            namespace,
          });
        } else {
          const { group, version, plural } = CRD_COORDS[kind];
          await clients.customObjectsApi.deleteNamespacedCustomObject({
            group,
            version,
            namespace,
            plural,
            name: policyName,
          });
        }
      } catch (error) {
        // Already absent (or the CRD isn't installed on this cluster) — nothing
        // to prune. Any other failure is logged but must not fail reconcile.
        if (!isK8sNotFoundError(error)) {
          removed = false;
          logger.warn(
            { err: error, namespace, policyName, kind },
            "[CodeSandbox] failed to prune stale policy",
          );
        }
      }
    }
    return removed;
  }

  private async applyNetworkPolicy(
    networkingApi: k8s.NetworkingV1Api,
    namespace: string,
    body: k8s.V1NetworkPolicy,
  ): Promise<void> {
    const name = body.metadata?.name as string;
    try {
      await networkingApi.createNamespacedNetworkPolicy({ namespace, body });
    } catch (error) {
      if (!isConflict(error)) throw error;
      await networkingApi.replaceNamespacedNetworkPolicy({
        name,
        namespace,
        body,
      });
    }
  }

  private async applyCustomPolicy(
    customObjectsApi: k8s.CustomObjectsApi,
    namespace: string,
    policy: Extract<
      SandboxEgressPolicyObject,
      { object: Record<string, unknown> }
    >,
  ): Promise<void> {
    const { group, version, plural } = CRD_COORDS[policy.kind];
    const body = policy.object;
    const name = (body.metadata as { name: string }).name;
    try {
      await customObjectsApi.createNamespacedCustomObject({
        group,
        version,
        namespace,
        plural,
        body,
      });
    } catch (error) {
      if (!isConflict(error)) throw error;
      // Merge-patch, not replace (PUT): the AWS ApplicationNetworkPolicy CRD
      // rejects a PUT without metadata.resourceVersion (422), and a merge patch
      // also leaves controller-owned fields like finalizers intact.
      await customObjectsApi.patchNamespacedCustomObject(
        {
          group,
          version,
          namespace,
          plural,
          name,
          body,
        },
        setHeaderOptions("Content-Type", PatchStrategy.MergePatch),
      );
    }
  }
}

function engineConfigMapName(engineId: string): string {
  return `${sandboxTargetResourceName(engineId)}-config`;
}

// Fixed namespace for deriving an organization's default-engine id. Arbitrary
// but constant, so the derived id is stable across restarts and processes.
const ORG_DEFAULT_ENGINE_NAMESPACE = "a7c3e0d2-6b1f-4e8a-9c5d-2f0b8e4a1d63";

/**
 * Stable target id for an organization's default. Organization ids are
 * non-UUID strings, but resource names and labels expect a canonical UUID, so
 * derive one deterministically from the org id. Distinct from any real
 * environment id (a random v4 UUID).
 */
function deriveOrgEngineId(organizationId: string): string {
  return uuidv5(organizationId, ORG_DEFAULT_ENGINE_NAMESPACE);
}

// Fixed namespace for deriving an agent's own engine id, distinct from the
// organization one so the two derivations can never meet.
const AGENT_ENGINE_NAMESPACE = "4f9b2c71-8e3d-4a5f-b6c0-91d7e2a8f354";

/**
 * Stable engine id for an agent with its own network policy. Derived rather
 * than the agent id itself, so it can never equal an environment's engine id.
 */
function deriveAgentEngineId(agentId: string): string {
  return uuidv5(agentId, AGENT_ENGINE_NAMESPACE);
}

const CRD_COORDS: Record<
  "CiliumNetworkPolicy" | "FQDNNetworkPolicy" | "ApplicationNetworkPolicy",
  { group: string; version: string; plural: string }
> = {
  CiliumNetworkPolicy: {
    group: "cilium.io",
    version: "v2",
    plural: "ciliumnetworkpolicies",
  },
  FQDNNetworkPolicy: {
    group: "networking.gke.io",
    version: "v1alpha1",
    plural: "fqdnnetworkpolicies",
  },
  ApplicationNetworkPolicy: {
    group: "networking.k8s.aws",
    version: "v1alpha1",
    plural: "applicationnetworkpolicies",
  },
};

function isConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("code" in error && error.code === 409) return true;
  if ("statusCode" in error && error.statusCode === 409) return true;
  if (
    "response" in error &&
    error.response &&
    typeof error.response === "object" &&
    "statusCode" in error.response &&
    error.response.statusCode === 409
  ) {
    return true;
  }
  return false;
}

export const codeSandboxManager = new CodeSandboxManager();
