import { createHash, randomBytes } from "node:crypto";
import type * as k8s from "@kubernetes/client-node";
import { PatchStrategy, setHeaderOptions } from "@kubernetes/client-node";
import config from "@/config";
import {
  getK8sNamespace,
  isK8sConflictError,
  isK8sNotFoundError,
} from "@/k8s/shared";
import logger from "@/logging";

/**
 * Agent Runtime without the Agent Sandbox controller.
 *
 * Every run is a `Sandbox` object, and warm capacity is `SandboxTemplate`,
 * `SandboxWarmPool` and `SandboxClaim` objects, all of which an upstream
 * controller turns into pods. A cluster where that controller and its CRDs
 * cannot be installed has neither. This module stands in for both: it serves
 * the same four kinds through the same client interface, keeps each object in
 * a ConfigMap, and reconciles them into Pods, PersistentVolumeClaims and
 * Services as the upstream controller does. The code that runs Agents does not
 * know which of the two it is talking to.
 *
 * Deletion is left to Kubernetes. A sandbox's Pod, volume and Service are
 * owned by its ConfigMap, and a claimed or pooled sandbox's ConfigMap by its
 * claim's or pool's, so a foreground delete removes dependents first and the
 * object stays readable, marked as deleting, until they are gone.
 *
 * Every platform replica reconciles. Each step either creates an object under
 * a fixed name or replaces a ConfigMap at the version it read, so two replicas
 * doing the same step cannot both succeed.
 */

const SANDBOX_GROUP = "agents.x-k8s.io";
const EXTENSIONS_GROUP = "extensions.agents.x-k8s.io";
const SANDBOX_API_VERSION = `${SANDBOX_GROUP}/v1beta1`;
const EXTENSIONS_API_VERSION = `${EXTENSIONS_GROUP}/v1beta1`;

const RESOURCES = {
  sandboxes: { group: SANDBOX_GROUP, kind: "Sandbox", prefix: "sbx" },
  sandboxclaims: {
    group: EXTENSIONS_GROUP,
    kind: "SandboxClaim",
    prefix: "sbxclaim",
  },
  sandboxtemplates: {
    group: EXTENSIONS_GROUP,
    kind: "SandboxTemplate",
    prefix: "sbxtpl",
  },
  sandboxwarmpools: {
    group: EXTENSIONS_GROUP,
    kind: "SandboxWarmPool",
    prefix: "sbxpool",
  },
} as const;
type Plural = keyof typeof RESOURCES;

/** On every ConfigMap that holds one of the four kinds: which kind. */
const KIND_LABEL = "archestra.io/builtin-sandbox-kind";
/** On every Pod, volume and Service of a sandbox: the sandbox's name. */
const SANDBOX_LABEL = "archestra.io/builtin-sandbox";
/** On an unclaimed pooled sandbox: its pool. Removed when a claim takes it. */
const POOL_MEMBER_LABEL = "agents.x-k8s.io/warm-pool-sandbox";
const CLAIM_UID_LABEL = "agents.x-k8s.io/claim-uid";
const TEMPLATE_REF_ANNOTATION = "agents.x-k8s.io/sandbox-template-ref";
const OBJECT_KEY = "object";
/** Marks an object this controller serves, as opposed to an upstream one. */
const SERVED_ANNOTATION = "archestra.io/builtin-sandbox";
/** How long to trust that the cluster has no upstream Agent Sandbox API. */
const UPSTREAM_ABSENT_RECHECK_MS = 10 * 60_000;
const RECONCILE_INTERVAL_MS = 2_000;
/** A namespace holding none of the four kinds is looked at this rarely. */
const IDLE_NAMESPACE_EVERY_TICKS = 15;
/** How often every namespace is searched for objects of the four kinds. */
const DISCOVER_EVERY_TICKS = 30;
const CLUSTER_DOMAIN = "svc.cluster.local";
const UPDATE_ATTEMPTS = 5;

interface StoredObject {
  apiVersion: string;
  kind: string;
  metadata: k8s.V1ObjectMeta;
  // oxlint-disable-next-line typescript/no-explicit-any -- four kinds, each read by field
  spec: any;
  // oxlint-disable-next-line typescript/no-explicit-any -- shaped per kind
  status?: any;
}

interface Entry {
  plural: Plural;
  configMap: k8s.V1ConfigMap;
  object: StoredObject;
}

type Condition = {
  type: string;
  status: "True" | "False";
  reason: string;
  message?: string;
};

/** Whether the platform reconciles sandboxes itself. */
export function usesBuiltinSandboxController(): boolean {
  return config.agentRuntime.sandboxController === "builtin";
}

/** Name of the ConfigMap holding an object of one of the four kinds. */
function builtinSandboxConfigMapName(
  kind: string,
  name: string,
): string | null {
  const resource = Object.values(RESOURCES).find(
    (entry) => entry.kind === kind,
  );
  return resource ? `archestra-${resource.prefix}-${name}` : null;
}

/**
 * The client the rest of the platform uses for custom objects, serving the
 * four sandbox kinds from this module and everything else from the cluster.
 */
export function withBuiltinSandboxes(
  customObjectsApi: k8s.CustomObjectsApi,
  coreApi: k8s.CoreV1Api,
): k8s.CustomObjectsApi {
  controller ??= new BuiltinSandboxController(coreApi);
  const served = controller;
  served.start();
  const ours = (request: { group?: string; plural?: string }) =>
    request.plural !== undefined &&
    request.plural in RESOURCES &&
    RESOURCES[request.plural as Plural].group === request.group;
  // Workspaces made before the platform reconciled them itself stay the
  // upstream controller's: each is read, changed and removed where it is, so
  // turning this on keeps them working until they end. New ones are ours.
  // Pools and templates are only ours: an upstream pool is removed, so it
  // stops holding spare capacity no new claim can take.
  let upstreamAbsentUntil = 0;
  const upstream = async <T>(
    call: () => Promise<T>,
  ): Promise<T | undefined> => {
    if (Date.now() < upstreamAbsentUntil) return undefined;
    try {
      return await call();
    } catch (error) {
      const code = statusCode(error);
      if (code === 404 || code === 403) {
        // No such API (404 for a whole resource type) or no right to it.
        return undefined;
      }
      throw error;
    }
  };
  const legacy = (plural: string) =>
    plural === "sandboxes" || plural === "sandboxclaims";
  // Ours first; one we do not have may be an upstream workspace's.
  const ownOrUpstream = async <T>(
    plural: string,
    own: () => Promise<T>,
    theirs: () => Promise<T>,
  ): Promise<T> => {
    try {
      return await own();
    } catch (error) {
      if (!legacy(plural) || statusCode(error) !== 404) throw error;
      let found: T | undefined;
      try {
        found = await upstream(theirs);
      } catch (upstreamError) {
        if (statusCode(upstreamError) === 404) throw error;
        throw upstreamError;
      }
      if (found === undefined) throw error;
      return found;
    }
  };
  const retired = new Set<string>();
  const retireUpstreamPools = async (request: ListRequest) => {
    const key = `${request.namespace}/${request.labelSelector ?? ""}`;
    if (retired.has(key)) return;
    const pools = (await upstream(() =>
      customObjectsApi.listNamespacedCustomObject(request),
    )) as { items?: StoredObject[] } | undefined;
    if (pools === undefined) {
      upstreamAbsentUntil = Date.now() + UPSTREAM_ABSENT_RECHECK_MS;
      return;
    }
    for (const pool of pools.items ?? []) {
      const poolName = pool.metadata.name as string;
      await customObjectsApi
        .deleteNamespacedCustomObject({
          ...request,
          name: poolName,
          propagationPolicy: "Foreground",
        })
        .catch(ignoreNotFound);
      // A warm pool's template carries the pool's name.
      await customObjectsApi
        .deleteNamespacedCustomObject({
          group: RESOURCES.sandboxtemplates.group,
          version: request.version,
          namespace: request.namespace,
          plural: "sandboxtemplates",
          name: poolName,
        })
        .catch(ignoreNotFound);
    }
    retired.add(key);
  };
  const overrides: Record<
    string,
    (request: never, ...rest: unknown[]) => Promise<unknown>
  > = {
    getAPIResources: async (request: { group: string; version: string }) => {
      const resources = Object.entries(RESOURCES)
        .filter(([, resource]) => resource.group === request.group)
        .map(([name, resource]) => ({
          name,
          kind: resource.kind,
          namespaced: true,
          singularName: resource.kind.toLowerCase(),
          verbs: ["create", "delete", "get", "list", "patch"],
        }));
      if (resources.length === 0) {
        return customObjectsApi.getAPIResources(request);
      }
      return {
        groupVersion: `${request.group}/${request.version}`,
        resources,
      };
    },
    getNamespacedCustomObject: (request: ObjectRequest, ...rest: unknown[]) =>
      ownOrUpstream(
        request.plural,
        () =>
          served.get(request.namespace, request.plural as Plural, request.name),
        () =>
          customObjectsApi.getNamespacedCustomObject(
            request,
            ...(rest as []),
          ) as Promise<StoredObject>,
      ),
    listNamespacedCustomObject: async (request: ListRequest) => {
      const own = await served.list(
        request.namespace,
        request.plural as Plural,
        request.labelSelector,
      );
      if (request.plural === "sandboxwarmpools") {
        await retireUpstreamPools(request).catch((error) =>
          logger.warn(
            { err: error, namespace: request.namespace },
            "[BuiltinSandbox] could not remove upstream warm pools",
          ),
        );
      }
      if (!legacy(request.plural)) return own;
      const theirs = (await upstream(() =>
        customObjectsApi.listNamespacedCustomObject(request),
      )) as { items?: StoredObject[] } | undefined;
      if (theirs === undefined) {
        upstreamAbsentUntil = Date.now() + UPSTREAM_ABSENT_RECHECK_MS;
      }
      return { items: [...own.items, ...(theirs?.items ?? [])] };
    },
    createNamespacedCustomObject: (request: CreateRequest) =>
      served.create(request.namespace, request.plural as Plural, request.body),
    patchNamespacedCustomObject: (request: PatchRequest, ...rest: unknown[]) =>
      ownOrUpstream(
        request.plural,
        () =>
          served.patch(
            request.namespace,
            request.plural as Plural,
            request.name,
            request.body,
          ),
        () =>
          customObjectsApi.patchNamespacedCustomObject(
            request,
            ...(rest as []),
          ) as Promise<StoredObject>,
      ),
    deleteNamespacedCustomObject: (
      request: ObjectRequest,
      ...rest: unknown[]
    ) =>
      ownOrUpstream(
        request.plural,
        () =>
          served.delete(
            request.namespace,
            request.plural as Plural,
            request.name,
          ),
        () =>
          customObjectsApi.deleteNamespacedCustomObject(
            request,
            ...(rest as []),
          ) as Promise<Record<string, never>>,
      ),
  };
  return new Proxy(customObjectsApi, {
    get(target, property, receiver) {
      const original = Reflect.get(target, property, receiver);
      const override =
        typeof property === "string" ? overrides[property] : undefined;
      if (!override) {
        return typeof original === "function"
          ? original.bind(target)
          : original;
      }
      return (
        request: { group?: string; plural?: string },
        ...rest: unknown[]
      ) =>
        property === "getAPIResources" || ours(request)
          ? override(request as never, ...rest)
          : (original as (...args: unknown[]) => unknown).call(
              target,
              request,
              ...rest,
            );
    },
  });
}

/**
 * @internal A second controller, independent of this process's, as another
 * platform replica runs one. For tests of replicas reconciling side by side.
 */
export function startBuiltinSandboxControllerReplica(
  coreApi: k8s.CoreV1Api,
): () => void {
  const replica = new BuiltinSandboxController(coreApi);
  replica.start();
  return () => replica.stop();
}

/** @internal exported for tests */
export function resetBuiltinSandboxController(): void {
  controller?.stop();
  controller = null;
}

let controller: BuiltinSandboxController | null = null;

interface ObjectRequest {
  group: string;
  version: string;
  namespace: string;
  plural: string;
  name: string;
}
interface ListRequest {
  group: string;
  version: string;
  namespace: string;
  plural: string;
  labelSelector?: string;
}
interface CreateRequest {
  namespace: string;
  plural: string;
  body: StoredObject;
}
interface PatchRequest extends ObjectRequest {
  body: unknown;
}

class BuiltinSandboxController {
  private timer: NodeJS.Timeout | null = null;
  private tick = 0;
  private readonly namespaces = new Set<string>();
  private readonly idleNamespaces = new Set<string>();
  /** One reconcile at a time per namespace, and at most one more waiting. */
  private readonly running = new Map<string, Promise<void>>();
  private readonly queued = new Map<string, Promise<void>>();
  /** Cleared when the platform may not list ConfigMaps in every namespace. */
  private canDiscover = true;

  constructor(private readonly coreApi: k8s.CoreV1Api) {
    this.namespaces.add(getK8sNamespace());
    for (const namespace of config.orchestrator.kubernetes
      .environmentNamespaces) {
      this.namespaces.add(namespace);
    }
    if (config.agentRuntime.namespace) {
      this.namespaces.add(config.agentRuntime.namespace);
    }
  }

  start(): void {
    if (this.timer) return;
    void this.discover();
    this.timer = setInterval(() => {
      this.tick++;
      if (this.tick % DISCOVER_EVERY_TICKS === 0) void this.discover();
      for (const namespace of this.namespaces) {
        if (
          this.idleNamespaces.has(namespace) &&
          this.tick % IDLE_NAMESPACE_EVERY_TICKS !== 0
        ) {
          continue;
        }
        void this.reconcile(namespace).catch((error: unknown) =>
          logger.debug(
            { err: error, namespace },
            "[BuiltinSandbox] reconcile failed; the next pass retries",
          ),
        );
      }
    }, RECONCILE_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Find every namespace that holds one of the four kinds. Upstream watches
   * the whole cluster; without this, a namespace only an Environment names
   * would go unwatched after a restart until the platform next touched it.
   * Where the platform may only see its own namespaces, the ones it is
   * configured with and the ones it calls into are watched instead.
   */
  private async discover(): Promise<void> {
    if (!this.canDiscover) return;
    try {
      let continuation: string | undefined;
      do {
        const page = await this.coreApi.listConfigMapForAllNamespaces({
          labelSelector: KIND_LABEL,
          limit: 500,
          _continue: continuation,
        });
        for (const configMap of page.items) {
          if (configMap.metadata?.namespace) {
            this.track(configMap.metadata.namespace);
          }
        }
        continuation = page.metadata?._continue || undefined;
      } while (continuation);
    } catch (error) {
      if (statusCode(error) === 403) {
        this.canDiscover = false;
        logger.info(
          "[BuiltinSandbox] cannot list ConfigMaps cluster-wide; watching the configured namespaces and the ones in use",
        );
        return;
      }
      logger.debug(
        { err: error },
        "[BuiltinSandbox] namespace discovery failed; the next pass retries",
      );
    }
  }

  // === The four kinds, as a client sees them ===

  async get(
    namespace: string,
    plural: Plural,
    name: string,
  ): Promise<StoredObject> {
    this.track(namespace);
    const entry = await this.read(namespace, plural, name);
    if (plural === "sandboxes") {
      const pod = await this.readPod(namespace, name);
      entry.object.status = sandboxStatus(entry.object, pod);
    } else if (plural === "sandboxwarmpools") {
      entry.object.status = await this.poolStatus(namespace, name);
    } else if (plural === "sandboxclaims") {
      entry.object.status = await this.claimStatus(namespace, entry.object);
    }
    return entry.object;
  }

  async list(
    namespace: string,
    plural: Plural,
    labelSelector?: string,
  ): Promise<{ items: StoredObject[] }> {
    this.track(namespace);
    const entries = await this.listEntries(
      namespace,
      [`${KIND_LABEL}=${plural}`, labelSelector].filter(Boolean).join(","),
    );
    return { items: entries.map((entry) => entry.object) };
  }

  async create(
    namespace: string,
    plural: Plural,
    body: StoredObject,
  ): Promise<StoredObject> {
    this.track(namespace);
    const entry = await this.createEntry(namespace, plural, body);
    await this.reconcile(namespace);
    return entry.object;
  }

  async patch(
    namespace: string,
    plural: Plural,
    name: string,
    body: unknown,
  ): Promise<StoredObject> {
    if (Array.isArray(body) || typeof body !== "object" || body === null) {
      throw apiError(415, "Only merge patches are supported for this kind");
    }
    this.track(namespace);
    const entry = await this.update(namespace, plural, name, (object) => {
      const { status: _status, ...patch } = body as Record<string, unknown>;
      return mergePatch(object, patch) as StoredObject;
    });
    await this.reconcile(namespace);
    return entry.object;
  }

  async delete(
    namespace: string,
    plural: Plural,
    name: string,
  ): Promise<Record<string, never>> {
    this.track(namespace);
    // Foreground: dependents go first, and the object stays readable with a
    // deletion timestamp until the last of them is gone.
    await this.coreApi.deleteNamespacedConfigMap({
      name: configMapName(plural, name),
      namespace,
      propagationPolicy: "Foreground",
    });
    return {};
  }

  // === Reconciliation ===

  /** Bring a namespace's Pods, volumes and Services in line with its objects. */
  reconcile(namespace: string): Promise<void> {
    const queued = this.queued.get(namespace);
    if (queued) return queued;
    const previous = this.running.get(namespace) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(() => {
        this.queued.delete(namespace);
        this.running.set(namespace, next);
        return this.reconcileNow(namespace);
      })
      .finally(() => {
        if (this.running.get(namespace) === next) {
          this.running.delete(namespace);
        }
      });
    this.queued.set(namespace, next);
    return next;
  }

  private async reconcileNow(namespace: string): Promise<void> {
    const entries = await this.listEntries(namespace, KIND_LABEL);
    if (entries.length === 0) {
      this.idleNamespaces.add(namespace);
      return;
    }
    this.idleNamespaces.delete(namespace);
    const pods = new Map(
      (
        await this.coreApi.listNamespacedPod({
          namespace,
          labelSelector: SANDBOX_LABEL,
        })
      ).items.map((pod) => [pod.metadata?.name as string, pod]),
    );
    const live = entries.filter(
      (entry) => !entry.configMap.metadata?.deletionTimestamp,
    );
    const of = (plural: Plural) =>
      live.filter((entry) => entry.plural === plural);
    const templates = new Map(
      of("sandboxtemplates").map((entry) => [name(entry), entry]),
    );
    const pools = new Map(
      of("sandboxwarmpools").map((entry) => [name(entry), entry]),
    );
    const sandboxes = of("sandboxes");
    const guarded = async (what: string, step: () => Promise<void>) => {
      try {
        await step();
      } catch (error) {
        logger.warn(
          { err: error, namespace, object: what },
          "[BuiltinSandbox] could not reconcile an object; the next pass retries",
        );
      }
    };

    for (const pool of pools.values()) {
      await guarded(`pool ${name(pool)}`, () =>
        this.reconcilePool({ namespace, pool, templates, sandboxes, pods }),
      );
    }
    for (const claim of of("sandboxclaims")) {
      await guarded(`claim ${name(claim)}`, () =>
        this.reconcileClaim({
          namespace,
          claim,
          templates,
          pools,
          sandboxes,
          pods,
        }),
      );
    }
    for (const sandbox of sandboxes) {
      await guarded(`sandbox ${name(sandbox)}`, () =>
        this.reconcileSandbox(namespace, sandbox, pods.get(name(sandbox))),
      );
    }
  }

  /** Keep a pool at its size: unclaimed sandboxes that have run nothing. */
  private async reconcilePool(params: {
    namespace: string;
    pool: Entry;
    templates: Map<string, Entry>;
    sandboxes: Entry[];
    pods: Map<string, k8s.V1Pod>;
  }): Promise<void> {
    const { namespace, pool, sandboxes, pods } = params;
    const poolName = name(pool);
    const template = params.templates.get(
      pool.object.spec.sandboxTemplateRef?.name,
    );
    if (!template) return;
    const all = sandboxes.filter((entry) => isPoolMember(entry, poolName));
    // A spare whose pod has finished can never be claimed: it gives way to a
    // new one instead of holding its place in the pool.
    const members: Entry[] = [];
    for (const entry of all) {
      if (isFinished(pods.get(name(entry)))) {
        await this.deleteSpare(namespace, entry, sandboxes);
      } else {
        members.push(entry);
      }
    }
    const wanted = Number(pool.object.spec.replicas ?? 0);
    for (let missing = wanted - members.length; missing > 0; missing--) {
      const created = await this.createEntry(
        namespace,
        "sandboxes",
        sandboxFromTemplate({
          template,
          namespace,
          name: `${poolName}-${randomBytes(3).toString("hex").slice(0, 5)}`,
          owner: pool,
          poolName,
        }),
      );
      sandboxes.push(created);
    }
    if (members.length <= wanted) return;
    // Give up the least useful first: not yet ready, then newest.
    const surplus = [...members]
      .sort(
        (a, b) =>
          Number(isReady(pods.get(name(a)))) -
            Number(isReady(pods.get(name(b)))) ||
          createdAt(b.configMap) - createdAt(a.configMap),
      )
      .slice(0, members.length - wanted);
    for (const entry of surplus) {
      await this.deleteSpare(namespace, entry, sandboxes);
    }
  }

  private async deleteSpare(
    namespace: string,
    entry: Entry,
    sandboxes: Entry[],
  ): Promise<void> {
    // Only at the version read: another replica may have handed this spare
    // to a claim since, and a taken sandbox is a run's, not the pool's.
    await this.coreApi
      .deleteNamespacedConfigMap({
        name: entry.configMap.metadata?.name as string,
        namespace,
        propagationPolicy: "Foreground",
        body: {
          preconditions: {
            resourceVersion: entry.configMap.metadata?.resourceVersion,
          },
        },
      })
      .catch((error) => {
        if (!isK8sNotFoundError(error) && !isK8sConflictError(error)) {
          throw error;
        }
      });
    sandboxes.splice(sandboxes.indexOf(entry), 1);
  }

  /**
   * Give a claim its sandbox: a ready one from the pool it names, or a new
   * one from the pool's template when the pool has none ready. Once a claim
   * passes its shutdown time its sandbox is deleted, volume included.
   */
  private async reconcileClaim(params: {
    namespace: string;
    claim: Entry;
    templates: Map<string, Entry>;
    pools: Map<string, Entry>;
    sandboxes: Entry[];
    pods: Map<string, k8s.V1Pod>;
  }): Promise<void> {
    const { namespace, claim, sandboxes, pods } = params;
    const claimName = name(claim);
    const assigned: string | undefined = claim.object.status?.sandbox?.name;
    const claimUid = claim.configMap.metadata?.uid as string;
    // The sandboxes this claim took: one, unless a pass took one and failed
    // before recording it on the claim, or two replicas raced for the claim.
    const own = sandboxes
      .filter(
        (entry) =>
          entry.object.metadata.labels?.[CLAIM_UID_LABEL] === claimUid &&
          !entry.configMap.metadata?.deletionTimestamp,
      )
      .sort((a, b) => createdAt(a.configMap) - createdAt(b.configMap));
    const shutdownTime: string | undefined =
      claim.object.spec.lifecycle?.shutdownTime;
    if (shutdownTime && Date.parse(shutdownTime) <= Date.now()) {
      const expiring = new Set(own.map(name));
      if (assigned) expiring.add(assigned);
      for (const sandboxName of expiring) {
        await this.delete(namespace, "sandboxes", sandboxName).catch(
          ignoreNotFound,
        );
      }
      if (assigned || !claim.object.status?.conditions?.length) {
        await this.update(namespace, "sandboxclaims", claimName, (object) => {
          object.status = {
            conditions: [
              {
                type: "Ready",
                status: "False",
                reason: "ClaimExpired",
                message: "Claim has expired",
              },
            ],
          };
        });
      }
      return;
    }
    if (assigned) {
      // Only the recorded sandbox serves the claim; any other it took goes.
      for (const extra of own) {
        if (name(extra) === assigned) continue;
        await this.delete(namespace, "sandboxes", name(extra)).catch(
          ignoreNotFound,
        );
      }
      return;
    }

    const poolName: string | undefined = claim.object.spec.warmPoolRef?.name;
    const pool = poolName ? params.pools.get(poolName) : undefined;
    const template = params.templates.get(
      pool?.object.spec.sandboxTemplateRef?.name ?? poolName,
    );
    const podLabels: Record<string, string> =
      claim.object.spec.additionalPodMetadata?.labels ?? {};
    const owner = ownerReference(claim);

    // One taken earlier is finished, not replaced by another.
    let sandboxName: string | null = own[0] ? name(own[0]) : null;
    const candidates = sandboxes
      .filter(
        (entry) =>
          !sandboxName &&
          poolName !== undefined &&
          isPoolMember(entry, poolName) &&
          !entry.configMap.metadata?.deletionTimestamp &&
          isReady(pods.get(name(entry))),
      )
      .sort((a, b) => createdAt(a.configMap) - createdAt(b.configMap));
    for (const candidate of candidates) {
      try {
        // Replaced at the version read, so one claim takes a given sandbox.
        const adopted = await this.update(
          namespace,
          "sandboxes",
          name(candidate),
          (object) => {
            // Another replica took it for this same claim a moment ago:
            // it is this claim's, so it is used, not given up for a new one.
            if (object.metadata.labels?.[CLAIM_UID_LABEL] === claimUid) return;
            if (object.metadata.labels?.[POOL_MEMBER_LABEL] !== poolName) {
              throw new TakenError();
            }
            const { [POOL_MEMBER_LABEL]: _pool, ...labels } =
              object.metadata.labels ?? {};
            object.metadata.labels = { ...labels, [CLAIM_UID_LABEL]: claimUid };
            object.metadata.ownerReferences = [owner];
            // On the template too, so a pod started after a suspension keeps them.
            object.spec.podTemplate.metadata = {
              ...object.spec.podTemplate.metadata,
              labels: {
                ...object.spec.podTemplate.metadata?.labels,
                ...podLabels,
              },
            };
          },
        );
        Object.assign(candidate, adopted);
        sandboxName = name(candidate);
        break;
      } catch (error) {
        if (!(error instanceof TakenError) && !isK8sNotFoundError(error)) {
          throw error;
        }
      }
    }
    if (sandboxName) {
      await this.coreApi
        .patchNamespacedPod(
          {
            name: sandboxName,
            namespace,
            // A claimed pod is no longer one of its pool's spares.
            body: {
              metadata: {
                labels: { ...podLabels, [POOL_MEMBER_LABEL]: null },
              },
            },
          },
          setHeaderOptions("Content-Type", PatchStrategy.MergePatch),
        )
        // A pod started later takes the labels from the sandbox's template.
        .catch(ignoreNotFound);
    } else {
      if (!template) {
        await this.update(namespace, "sandboxclaims", claimName, (object) => {
          object.status = {
            conditions: [
              {
                type: "Ready",
                status: "False",
                reason: "InvalidTemplate",
                message: "The claim's warm pool or its template does not exist",
              },
            ],
          };
        });
        return;
      }
      const body = sandboxFromTemplate({
        template,
        namespace,
        name: claimName,
        owner: claim,
        podLabels,
      });
      try {
        sandboxes.push(await this.createEntry(namespace, "sandboxes", body));
      } catch (error) {
        if (!isK8sConflictError(error)) throw error;
      }
      sandboxName = claimName;
    }

    const chosen = sandboxName;
    const committed = await this.update(
      namespace,
      "sandboxclaims",
      claimName,
      (object) => {
        // Another replica served this claim first; its choice stands.
        if (object.status?.sandbox?.name) return;
        object.status = { sandbox: { name: chosen }, conditions: [] };
      },
    );
    const winner: string | undefined = committed.object.status?.sandbox?.name;
    // Whichever this pass chose and lost goes, a new one named after the
    // claim included: it would otherwise be found by the claim's name.
    if (winner && winner !== chosen) {
      await this.delete(namespace, "sandboxes", chosen).catch(ignoreNotFound);
    }
  }

  private async reconcileSandbox(
    namespace: string,
    sandbox: Entry,
    pod: k8s.V1Pod | undefined,
  ): Promise<void> {
    const sandboxName = name(sandbox);
    const { spec } = sandbox.object;
    const expired = isExpired(sandbox.object);
    if (expired || spec.operatingMode === "Suspended") {
      if (pod && !pod.metadata?.deletionTimestamp) {
        await this.coreApi
          .deleteNamespacedPod({ name: sandboxName, namespace })
          .catch(ignoreNotFound);
      }
      // An expired sandbox keeps its volume and gives up its address, also
      // when it was suspended (no pod) before it expired.
      if (expired && spec.service) {
        await this.coreApi
          .deleteNamespacedService({ name: sandboxName, namespace })
          .catch(ignoreNotFound);
      }
      return;
    }
    // A pod that exists is left alone whatever its phase: one that failed or
    // finished is the run's outcome, not something to start again.
    if (pod) return;

    const owner = configMapOwnerReference(sandbox.configMap);
    const poolName = sandbox.object.metadata.labels?.[POOL_MEMBER_LABEL];
    const labels = {
      [SANDBOX_LABEL]: sandboxName,
      "agents.x-k8s.io/sandbox-name-hash": nameHash(sandboxName),
    };
    const claimTemplates: Array<{
      metadata: k8s.V1ObjectMeta;
      spec: k8s.V1PersistentVolumeClaimSpec;
    }> = spec.volumeClaimTemplates ?? [];
    for (const claimTemplate of claimTemplates) {
      await this.coreApi
        .createNamespacedPersistentVolumeClaim({
          namespace,
          body: {
            metadata: {
              name: `${claimTemplate.metadata.name}-${sandboxName}`,
              namespace,
              labels: { ...claimTemplate.metadata.labels, ...labels },
              ownerReferences: [owner],
            },
            spec: claimTemplate.spec,
          },
        })
        .catch(ignoreConflict);
    }
    if (spec.service) {
      await this.coreApi
        .createNamespacedService({
          namespace,
          body: {
            metadata: {
              name: sandboxName,
              namespace,
              labels,
              ownerReferences: [owner],
            },
            spec: { clusterIP: "None", selector: labels },
          },
        })
        .catch(ignoreConflict);
    }
    const template: k8s.V1PodTemplateSpec = spec.podTemplate;
    await this.coreApi
      .createNamespacedPod({
        namespace,
        body: {
          metadata: {
            name: sandboxName,
            namespace,
            labels: {
              ...template.metadata?.labels,
              ...labels,
              ...(poolName ? { [POOL_MEMBER_LABEL]: nameHash(poolName) } : {}),
            },
            annotations: template.metadata?.annotations,
            ownerReferences: [owner],
          },
          spec: {
            ...(template.spec as k8s.V1PodSpec),
            volumes: [
              ...(template.spec?.volumes ?? []),
              ...claimTemplates.map((claimTemplate) => ({
                name: claimTemplate.metadata.name as string,
                persistentVolumeClaim: {
                  claimName: `${claimTemplate.metadata.name}-${sandboxName}`,
                },
              })),
            ],
          },
        },
      })
      .catch(ignoreConflict);
  }

  private async poolStatus(
    namespace: string,
    poolName: string,
  ): Promise<{ replicas: number; readyReplicas: number; selector: string }> {
    const selector = `${POOL_MEMBER_LABEL}=${nameHash(poolName)}`;
    const members = await this.listEntries(
      namespace,
      `${KIND_LABEL}=sandboxes,${POOL_MEMBER_LABEL}=${poolName}`,
    );
    const names = new Set(
      members
        .filter((entry) => !entry.configMap.metadata?.deletionTimestamp)
        .map(name),
    );
    if (names.size === 0) return { replicas: 0, readyReplicas: 0, selector };
    const pods = await this.coreApi.listNamespacedPod({
      namespace,
      labelSelector: SANDBOX_LABEL,
    });
    return {
      replicas: names.size,
      readyReplicas: pods.items.filter(
        (pod) => names.has(pod.metadata?.name as string) && isReady(pod),
      ).length,
      selector,
    };
  }

  /** What a claim reports: its sandbox's address and readiness, as upstream. */
  private async claimStatus(
    namespace: string,
    claim: StoredObject,
  ): Promise<StoredObject["status"]> {
    const stored = claim.status ?? {};
    const sandboxName: string | undefined = stored.sandbox?.name;
    if (!sandboxName) return { sandbox: {}, conditions: [], ...stored };
    let sandbox: Entry;
    try {
      sandbox = await this.read(namespace, "sandboxes", sandboxName);
    } catch (error) {
      if (isK8sNotFoundError(error)) return stored;
      throw error;
    }
    const status = sandboxStatus(
      sandbox.object,
      await this.readPod(namespace, sandboxName),
    );
    return {
      ...stored,
      sandbox: {
        name: sandboxName,
        ...(status.podIPs ? { podIPs: status.podIPs } : {}),
        ...(status.serviceFQDN ? { serviceFQDN: status.serviceFQDN } : {}),
      },
      conditions: status.conditions.filter(
        (condition) => condition.type === "Ready",
      ),
    };
  }

  // === Storage ===

  private async read(
    namespace: string,
    plural: Plural,
    objectName: string,
  ): Promise<Entry> {
    const configMap = await this.coreApi.readNamespacedConfigMap({
      name: configMapName(plural, objectName),
      namespace,
    });
    return toEntry(configMap);
  }

  private async listEntries(
    namespace: string,
    labelSelector: string,
  ): Promise<Entry[]> {
    const entries: Entry[] = [];
    let continuation: string | undefined;
    do {
      const page = await this.coreApi.listNamespacedConfigMap({
        namespace,
        labelSelector,
        limit: 500,
        _continue: continuation,
      });
      for (const configMap of page.items) {
        if (configMap.data?.[OBJECT_KEY]) entries.push(toEntry(configMap));
      }
      continuation = page.metadata?._continue || undefined;
    } while (continuation);
    return entries;
  }

  private async createEntry(
    namespace: string,
    plural: Plural,
    body: StoredObject,
  ): Promise<Entry> {
    if (!body.metadata?.name) {
      throw apiError(422, "metadata.name is required");
    }
    const { status: _status, ...object } = body;
    const configMap = await this.coreApi.createNamespacedConfigMap({
      namespace,
      body: toConfigMap(namespace, plural, {
        ...object,
        apiVersion:
          RESOURCES[plural].group === SANDBOX_GROUP
            ? SANDBOX_API_VERSION
            : EXTENSIONS_API_VERSION,
        kind: RESOURCES[plural].kind,
      }),
    });
    return toEntry(configMap);
  }

  /** Read, change and write back at the version read; a lost race re-reads. */
  private async update(
    namespace: string,
    plural: Plural,
    objectName: string,
    change: (object: StoredObject) => StoredObject | undefined,
  ): Promise<Entry> {
    for (let attempt = 0; ; attempt++) {
      const entry = await this.read(namespace, plural, objectName);
      const before = JSON.stringify(entry.object);
      const changed = change(entry.object) ?? entry.object;
      if (JSON.stringify(changed) === before) return entry;
      try {
        const configMap = await this.coreApi.replaceNamespacedConfigMap({
          name: configMapName(plural, objectName),
          namespace,
          body: {
            ...toConfigMap(namespace, plural, changed),
            metadata: {
              ...toConfigMap(namespace, plural, changed).metadata,
              resourceVersion: entry.configMap.metadata?.resourceVersion,
              // Kubernetes owns these while a foreground delete is under way.
              finalizers: entry.configMap.metadata?.finalizers,
            },
          },
        });
        return toEntry(configMap);
      } catch (error) {
        if (!isK8sConflictError(error) || attempt + 1 >= UPDATE_ATTEMPTS) {
          throw error;
        }
      }
    }
  }

  private async readPod(
    namespace: string,
    podName: string,
  ): Promise<k8s.V1Pod | undefined> {
    try {
      return await this.coreApi.readNamespacedPod({ name: podName, namespace });
    } catch (error) {
      if (isK8sNotFoundError(error)) return undefined;
      throw error;
    }
  }

  private track(namespace: string): void {
    this.namespaces.add(namespace);
    this.idleNamespaces.delete(namespace);
  }
}

// === Internal helpers

/** A pooled sandbox another claim took between the list and the write. */
class TakenError extends Error {}

function configMapName(plural: Plural, objectName: string): string {
  return `archestra-${RESOURCES[plural].prefix}-${objectName}`;
}

function name(entry: Entry): string {
  return entry.object.metadata.name as string;
}

function toConfigMap(
  namespace: string,
  plural: Plural,
  object: StoredObject,
): k8s.V1ConfigMap {
  const {
    uid: _uid,
    resourceVersion: _resourceVersion,
    creationTimestamp: _creationTimestamp,
    deletionTimestamp: _deletionTimestamp,
    ...metadata
  } = object.metadata;
  const { [SERVED_ANNOTATION]: _served, ...annotations } =
    metadata.annotations ?? {};
  const stored: StoredObject = {
    apiVersion: object.apiVersion,
    kind: object.kind,
    metadata: {
      ...metadata,
      ...(Object.keys(annotations).length
        ? { annotations }
        : { annotations: undefined }),
      namespace,
    },
    spec: object.spec,
    ...(object.status === undefined ? {} : { status: object.status }),
  };
  return {
    metadata: {
      name: configMapName(plural, metadata.name as string),
      namespace,
      // The object's own labels too, so a list by selector is one API call.
      labels: {
        ...metadata.labels,
        "app.kubernetes.io/managed-by": "archestra",
        [KIND_LABEL]: plural,
      },
      // Owners are named as the kinds callers know. The ConfigMap is owned by
      // what Kubernetes can resolve: the ConfigMap that holds each of them.
      ownerReferences: metadata.ownerReferences?.map(resolvableOwner),
    },
    data: { [OBJECT_KEY]: JSON.stringify(stored) },
  };
}

function toEntry(configMap: k8s.V1ConfigMap): Entry {
  const object = JSON.parse(
    configMap.data?.[OBJECT_KEY] ?? "null",
  ) as StoredObject | null;
  const plural = configMap.metadata?.labels?.[KIND_LABEL] as Plural | undefined;
  if (!object || !plural || !(plural in RESOURCES)) {
    throw apiError(500, "A stored sandbox object is unreadable");
  }
  object.metadata = {
    ...object.metadata,
    annotations: {
      ...object.metadata.annotations,
      [SERVED_ANNOTATION]: "true",
    },
    namespace: configMap.metadata?.namespace,
    uid: configMap.metadata?.uid,
    resourceVersion: configMap.metadata?.resourceVersion,
    creationTimestamp: configMap.metadata?.creationTimestamp,
    ...(configMap.metadata?.deletionTimestamp
      ? { deletionTimestamp: configMap.metadata.deletionTimestamp }
      : {}),
  };
  return { plural, configMap, object };
}

/** How one of the four kinds is named as an owner by callers. */
function ownerReference(entry: Entry): k8s.V1OwnerReference {
  return {
    apiVersion: entry.object.apiVersion,
    kind: entry.object.kind,
    name: name(entry),
    uid: entry.configMap.metadata?.uid as string,
    controller: true,
    blockOwnerDeletion: true,
  };
}

function configMapOwnerReference(
  configMap: k8s.V1ConfigMap,
): k8s.V1OwnerReference {
  return {
    apiVersion: "v1",
    kind: "ConfigMap",
    name: configMap.metadata?.name as string,
    uid: configMap.metadata?.uid as string,
    controller: true,
    blockOwnerDeletion: true,
  };
}

/** Whether this controller serves an object, rather than the upstream one. */
export function isBuiltinSandboxObject(object: {
  metadata?: { annotations?: Record<string, string> };
}): boolean {
  return object.metadata?.annotations?.[SERVED_ANNOTATION] === "true";
}

/**
 * An owner reference Kubernetes can follow. One of the four kinds has no API
 * in the cluster, so it is named by the ConfigMap that holds it, which has the
 * same uid.
 */
export function resolvableOwner(
  owner: k8s.V1OwnerReference,
): k8s.V1OwnerReference {
  const configMap = builtinSandboxConfigMapName(owner.kind, owner.name);
  if (!configMap) return owner;
  return {
    apiVersion: "v1",
    kind: "ConfigMap",
    name: configMap,
    uid: owner.uid,
    controller: owner.controller,
    blockOwnerDeletion: true,
  };
}

function sandboxFromTemplate(params: {
  template: Entry;
  namespace: string;
  name: string;
  /** The pool or claim the sandbox belongs to. */
  owner: Entry;
  /** Set for a pool's spare, which a claim may take. */
  poolName?: string;
  podLabels?: Record<string, string>;
}): StoredObject {
  const { template } = params;
  const podTemplate = structuredClone(
    template.object.spec.podTemplate,
  ) as k8s.V1PodTemplateSpec;
  podTemplate.metadata = {
    ...podTemplate.metadata,
    labels: { ...podTemplate.metadata?.labels, ...params.podLabels },
  };
  return {
    apiVersion: SANDBOX_API_VERSION,
    kind: "Sandbox",
    metadata: {
      name: params.name,
      namespace: params.namespace,
      labels: {
        "agents.x-k8s.io/launch-type": params.poolName ? "warm" : "cold",
        ...(params.poolName
          ? { [POOL_MEMBER_LABEL]: params.poolName }
          : { [CLAIM_UID_LABEL]: params.owner.configMap.metadata?.uid ?? "" }),
      },
      annotations: { [TEMPLATE_REF_ANNOTATION]: name(template) },
      ownerReferences: [ownerReference(params.owner)],
    },
    spec: {
      operatingMode: "Running",
      service: template.object.spec.service ?? true,
      shutdownPolicy: "Retain",
      volumeClaimTemplates: template.object.spec.volumeClaimTemplates ?? [],
      podTemplate,
    },
  };
}

interface SandboxStatus {
  conditions: Condition[];
  selector: string;
  service?: string;
  serviceFQDN?: string;
  podIPs?: string[];
  nodeName?: string;
}

function sandboxStatus(
  sandbox: StoredObject,
  pod: k8s.V1Pod | undefined,
): SandboxStatus {
  const suspended = sandbox.spec.operatingMode === "Suspended";
  const conditions: Condition[] = [
    suspended && !pod
      ? { type: "Suspended", status: "True", reason: "PodTerminated" }
      : { type: "Suspended", status: "False", reason: "NotSuspended" },
  ];
  const scheduled = pod?.status?.conditions?.find(
    (condition) => condition.type === "PodScheduled",
  );
  if (scheduled) {
    conditions.push({
      type: "PodScheduled",
      status: scheduled.status === "True" ? "True" : "False",
      reason: scheduled.reason ?? "PodScheduled",
    });
  }
  const phase = pod?.status?.phase;
  if (isExpired(sandbox)) {
    conditions.push({
      type: "Ready",
      status: "False",
      reason: "SandboxExpired",
      message: "Sandbox has expired",
    });
  } else if (suspended) {
    conditions.push({
      type: "Ready",
      status: "False",
      reason: "SandboxSuspended",
      message: "Sandbox is suspended",
    });
  } else if (phase === "Failed" || phase === "Succeeded") {
    const reason = phase === "Failed" ? "PodFailed" : "PodSucceeded";
    conditions.push(
      { type: "Ready", status: "False", reason },
      { type: "Finished", status: "True", reason },
    );
  } else if (isReady(pod)) {
    conditions.push({
      type: "Ready",
      status: "True",
      reason: "DependenciesReady",
      message: "Pod is Ready; Service Exists",
    });
  } else {
    conditions.push({
      type: "Ready",
      status: "False",
      reason: "DependenciesNotReady",
    });
  }
  const sandboxName = sandbox.metadata.name as string;
  // An expired sandbox has given up its address.
  const addressed = sandbox.spec.service && !isExpired(sandbox);
  const podIPs = pod?.status?.podIPs
    ?.map((entry) => entry.ip)
    .filter((ip): ip is string => Boolean(ip));
  return {
    conditions,
    selector: `agents.x-k8s.io/sandbox-name-hash=${nameHash(sandboxName)}`,
    ...(addressed
      ? {
          service: sandboxName,
          serviceFQDN: `${sandboxName}.${sandbox.metadata.namespace}.${CLUSTER_DOMAIN}`,
        }
      : {}),
    ...(podIPs?.length ? { podIPs } : {}),
    ...(pod?.spec?.nodeName ? { nodeName: pod.spec.nodeName } : {}),
  };
}

function isExpired(sandbox: StoredObject): boolean {
  const shutdownTime: string | undefined = sandbox.spec.shutdownTime;
  return (
    Boolean(shutdownTime) && Date.parse(shutdownTime as string) <= Date.now()
  );
}

function isPoolMember(entry: Entry, poolName: string): boolean {
  return (
    entry.plural === "sandboxes" &&
    entry.object.metadata.labels?.[POOL_MEMBER_LABEL] === poolName
  );
}

function isFinished(pod: k8s.V1Pod | undefined): boolean {
  const phase = pod?.status?.phase;
  return phase === "Failed" || phase === "Succeeded";
}

function isReady(pod: k8s.V1Pod | undefined): boolean {
  return Boolean(
    pod &&
    !pod.metadata?.deletionTimestamp &&
    pod.status?.phase === "Running" &&
    pod.status.conditions?.some(
      (condition) => condition.type === "Ready" && condition.status === "True",
    ),
  );
}

function createdAt(configMap: k8s.V1ConfigMap): number {
  return new Date(configMap.metadata?.creationTimestamp ?? 0).getTime();
}

function nameHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

/** RFC 7386: objects merge key by key, null removes a key, the rest replace. */
function mergePatch(target: unknown, patch: unknown): unknown {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
    return patch;
  }
  const result: Record<string, unknown> =
    typeof target === "object" && target !== null && !Array.isArray(target)
      ? { ...(target as Record<string, unknown>) }
      : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else result[key] = mergePatch(result[key], value);
  }
  return result;
}

function statusCode(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as {
    code?: unknown;
    statusCode?: unknown;
    response?: { statusCode?: unknown };
  };
  for (const value of [
    candidate.code,
    candidate.statusCode,
    candidate.response?.statusCode,
  ]) {
    if (typeof value === "number") return value;
  }
  return undefined;
}

function apiError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode, code: statusCode });
}

function ignoreNotFound(error: unknown): void {
  if (!isK8sNotFoundError(error)) throw error;
}

function ignoreConflict(error: unknown): void {
  if (!isK8sConflictError(error)) throw error;
}
