import type * as k8s from "@kubernetes/client-node";
import { PatchStrategy } from "@kubernetes/client-node";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, vi } from "vitest";
import db, { schema } from "@/database";
import { podSandboxBackend } from "@/sandbox-runtime/pod-backend";
import { beforeEach, test as it } from "@/test";

vi.mock("@/sandbox-runtime/pod-backend", () => ({
  podSandboxBackend: { prewarm: vi.fn(), forget: vi.fn() },
}));

vi.mock("@/k8s/shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/k8s/shared")>()),
  isK8sConfigured: vi.fn(),
  getK8sNamespace: vi.fn(),
  loadKubeConfig: vi.fn(),
  createK8sClients: vi.fn(),
}));

vi.mock("@/k8s/capabilities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/k8s/capabilities")>()),
  getK8sCapabilities: vi.fn(),
}));

vi.mock("@/k8s/cluster-dns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/k8s/cluster-dns")>()),
  clusterDnsResolver: { getClusterDnsIps: vi.fn() },
}));

// reconcileEnvironment short-circuits unless the sandbox feature is on; flip the
// flag, leaving the rest of config real so the StatefulSet builder tests stand.
vi.mock("@/config", async () =>
  (await import("@/test/mocks/config")).configModuleMock({
    skillsSandbox: { enabled: true },
  }),
);

// Mock the leaf module (not the @/models barrel) so the override propagates
// through the index's `export { default as OrganizationModel }` re-export to the
// manager's own import — mocking the barrel does not. resolveEffectiveNetworkPolicy
// is left real: it's a pure resolver, so asserting its result proves the wiring.
vi.mock("@/models/organization", () => ({
  default: {
    getDefaultEngineTarget: vi.fn(),
    getDefaultNetworkPolicy: vi.fn(),
    listDefaultEngineTargets: vi.fn(),
  },
}));

import config from "@/config";
import { getK8sCapabilities } from "@/k8s/capabilities";
import { clusterDnsResolver } from "@/k8s/cluster-dns";
import {
  resetPlatformNodeSelectorCache,
  resetPlatformTolerationsCache,
} from "@/k8s/mcp-server-runtime/k8s-deployment";
import {
  createK8sClients,
  getK8sNamespace,
  isK8sConfigured,
  loadKubeConfig,
} from "@/k8s/shared";
import OrganizationModel from "@/models/organization";
import type { Environment, NetworkPolicy, Organization } from "@/types";
import { isUuid } from "@/utils/uuid";
import { daggerEnvironmentRuntimeManager } from "./manager";

const mockIsK8sConfigured = vi.mocked(isK8sConfigured);
const mockGetK8sNamespace = vi.mocked(getK8sNamespace);
const mockLoadKubeConfig = vi.mocked(loadKubeConfig);
const mockCreateK8sClients = vi.mocked(createK8sClients);
const mockGetK8sCapabilities = vi.mocked(getK8sCapabilities);
const mockGetClusterDnsIps = vi.mocked(clusterDnsResolver.getClusterDnsIps);

let testOrganizationId: string;
beforeEach(async ({ makeOrganization }) => {
  testOrganizationId = (await makeOrganization()).id;
});

// Policy/scheduling tests use real Environment rows; lifecycle races are tested
// separately against the real Kubernetes client at its HTTP boundary.
async function reconcilePersistedEnvironment(environment: Environment) {
  const [row] = await db
    .insert(schema.environmentsTable)
    .values({
      ...environment,
      organizationId: testOrganizationId,
      name: "Engine policy test",
    })
    .onConflictDoUpdate({
      target: schema.environmentsTable.id,
      set: {
        namespace: environment.namespace,
        networkPolicy: environment.networkPolicy,
      },
    })
    .returning();
  return daggerEnvironmentRuntimeManager.reconcileEnvironment(row);
}

// The organization model is mocked here, so agents are inserted as plain rows.
async function insertAgent(values: {
  environmentId?: string;
  networkPolicy: NetworkPolicy | null;
}) {
  const [row] = await db
    .insert(schema.agentsTable)
    .values({
      name: `Agent ${crypto.randomUUID().slice(0, 8)}`,
      organizationId: testOrganizationId,
      scope: "personal",
      ...values,
    })
    .returning();
  return row;
}

// Every reconcile first applies the namespace-wide ingress deny; these tests
// look at the engine's own egress policies.
function egressPolicyBodies(create: ReturnType<typeof vi.fn>) {
  return create.mock.calls
    .map((args) => args[0].body)
    .filter((body) => body.metadata?.name !== "dagger-engine-deny-ingress");
}

const OFF_POLICY: NetworkPolicy = {
  egressMode: "off",
  domainPreset: "none",
  allowedDomains: [],
  allowedCidrs: [],
};

function makeEnv(overrides: Partial<Environment> = {}): Environment {
  return {
    id: "abcdef00-1111-2222-3333-444455556666",
    organizationId: "org-1",
    namespace: null,
    networkPolicy: null,
    ...overrides,
  } as unknown as Environment;
}

function makeOrg(overrides: Partial<Organization> = {}): Organization {
  return {
    id: "default-org",
    defaultEnvironmentNamespace: null,
    defaultNetworkPolicy: null,
    ...overrides,
  } as unknown as Organization;
}

describe("environmentTargetForEnvironment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetK8sNamespace.mockReturnValue("archestra-release");
  });

  it("returns undefined when Kubernetes is not configured", () => {
    mockIsK8sConfigured.mockReturnValue(false);
    expect(
      daggerEnvironmentRuntimeManager.environmentTargetForEnvironment(
        makeEnv(),
      ),
    ).toBeUndefined();
  });

  it("returns the environment id + its explicit namespace", () => {
    mockIsK8sConfigured.mockReturnValue(true);
    const env = makeEnv({ namespace: "ns-production" });
    expect(
      daggerEnvironmentRuntimeManager.environmentTargetForEnvironment(env),
    ).toEqual({
      environmentId: "abcdef00-1111-2222-3333-444455556666",
      namespace: "ns-production",
    });
  });

  it("falls back to the release namespace when the environment has no namespace", () => {
    mockIsK8sConfigured.mockReturnValue(true);
    expect(
      daggerEnvironmentRuntimeManager.environmentTargetForEnvironment(
        makeEnv({ namespace: null }),
      ),
    ).toEqual({
      environmentId: "abcdef00-1111-2222-3333-444455556666",
      namespace: "archestra-release",
    });
  });

  it("treats a blank namespace as no namespace", () => {
    mockIsK8sConfigured.mockReturnValue(true);
    expect(
      daggerEnvironmentRuntimeManager.environmentTargetForEnvironment(
        makeEnv({ namespace: "   " }),
      )?.namespace,
    ).toBe("archestra-release");
  });
});

describe("organizationDefaultTarget", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetK8sNamespace.mockReturnValue("archestra-release");
    mockIsK8sConfigured.mockReturnValue(true);
  });

  it("returns undefined when Kubernetes is not configured", () => {
    mockIsK8sConfigured.mockReturnValue(false);
    expect(
      daggerEnvironmentRuntimeManager.organizationDefaultTarget(makeOrg()),
    ).toBeUndefined();
  });

  it("derives a canonical UUID engine id from the non-UUID org id", () => {
    const target =
      daggerEnvironmentRuntimeManager.organizationDefaultTarget(makeOrg());
    expect(target?.environmentId).toBeDefined();
    // The org id ("default-org") is not a UUID, but the engine id must be one so
    // the kube-pod:// address passes its NAPI UUID validation.
    expect(isUuid(target?.environmentId ?? "")).toBe(true);
  });

  it("derives the same id for the same org and different ids for different orgs", () => {
    const a1 = daggerEnvironmentRuntimeManager.organizationDefaultTarget(
      makeOrg({ id: "org-a" }),
    )?.environmentId;
    const a2 = daggerEnvironmentRuntimeManager.organizationDefaultTarget(
      makeOrg({ id: "org-a" }),
    )?.environmentId;
    const b = daggerEnvironmentRuntimeManager.organizationDefaultTarget(
      makeOrg({ id: "org-b" }),
    )?.environmentId;
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
  });

  // Golden vector. The engine id is a UUIDv5 of the org id under a fixed
  // namespace constant, and it is the pod's identity: change that constant and
  // every organization silently re-keys to a new engine, orphaning the running
  // StatefulSet and stranding its Retain-policy PVC. Determinism within a run
  // cannot catch that — only a pinned value across releases can. Cross-checked
  // against an independent uuid5 implementation.
  it.each([
    ["org-golden-1", "057d66d6-e4d6-5e5b-9072-ed0f1b5c78c2"],
    ["org-abc", "76c4c009-e725-55ad-94ac-248c98da59d5"],
  ])("derives a stable engine id for %s across releases", (id, expected) => {
    expect(
      daggerEnvironmentRuntimeManager.organizationDefaultTarget(makeOrg({ id }))
        ?.environmentId,
    ).toBe(expected);
  });

  it("uses the org's default namespace, else the release namespace", () => {
    expect(
      daggerEnvironmentRuntimeManager.organizationDefaultTarget(
        makeOrg({ defaultEnvironmentNamespace: "ns-team" }),
      )?.namespace,
    ).toBe("ns-team");
    expect(
      daggerEnvironmentRuntimeManager.organizationDefaultTarget(
        makeOrg({ defaultEnvironmentNamespace: null }),
      )?.namespace,
    ).toBe("archestra-release");
  });

  // Rows written before the namespace was validated can hold anything. Such a
  // value would fail the Kubernetes create and be rejected by the kube-pod://
  // target's UUID/RFC1123 validation, wedging every sandbox run for that org.
  it.each([
    ["Team-A", "uppercase"],
    ["a.b.example.com", "dots"],
    ["x".repeat(64), "over 63 characters"],
    ["-leading-hyphen", "leading hyphen"],
    ["under_score", "underscore"],
  ])(
    "falls back to the release namespace for a stored %s namespace (%s)",
    (namespace) => {
      expect(
        daggerEnvironmentRuntimeManager.organizationDefaultTarget(
          makeOrg({ defaultEnvironmentNamespace: namespace }),
        )?.namespace,
      ).toBe("archestra-release");
    },
  );
});

describe("buildEngineStatefulSet", () => {
  const ENGINE_ID = "abcdef00-1111-2222-3333-444455556666";
  function build(): k8s.V1StatefulSet {
    return (
      daggerEnvironmentRuntimeManager as unknown as {
        buildEngineStatefulSet(
          engineId: string,
          ns: string,
          scheduling: { nodeSelector: null; tolerations: null },
        ): k8s.V1StatefulSet;
      }
    ).buildEngineStatefulSet(ENGINE_ID, "ns-x", {
      nodeSelector: null,
      tolerations: null,
    });
  }

  it("sources engine resources from config so small clusters can override them", () => {
    const engine = config.daggerRuntime.engine;
    const original = { ...engine };
    // Every value differs from the shipped default, so hardcoding a default in
    // buildEngineStatefulSet fails here instead of passing by coincidence.
    Object.assign(engine, {
      cpuRequest: "500m",
      memoryRequest: "512Mi",
      memoryLimit: "1Gi",
      cacheStorage: "10Gi",
    });
    try {
      const sts = build();
      const container = sts.spec?.template.spec?.containers[0];
      expect(container?.resources?.requests?.cpu).toBe("500m");
      expect(container?.resources?.requests?.memory).toBe("512Mi");
      expect(container?.resources?.limits?.memory).toBe("1Gi");
      expect(
        sts.spec?.volumeClaimTemplates?.[0].spec?.resources?.requests?.storage,
      ).toBe("10Gi");
    } finally {
      Object.assign(engine, original);
    }
  });

  it("persists /var/lib/dagger on a per-replica PVC, not an emptyDir", () => {
    const sts = build();
    const vct = sts.spec?.volumeClaimTemplates ?? [];
    expect(vct).toHaveLength(1);
    expect(vct[0].metadata?.name).toBe("varlib");
    expect(vct[0].spec?.accessModes).toEqual(["ReadWriteOnce"]);
    expect(vct[0].spec?.resources?.requests?.storage).toBe("50Gi");
    // The cache PVC must survive engine deletion/scale-down so a teardown
    // doesn't discard the warm buildkit cache.
    expect(sts.spec?.persistentVolumeClaimRetentionPolicy).toEqual({
      whenDeleted: "Retain",
      whenScaled: "Retain",
    });

    const podSpec = sts.spec?.template.spec;
    expect(
      podSpec?.containers[0].volumeMounts?.find(
        (m) => m.mountPath === "/var/lib/dagger",
      )?.name,
    ).toBe("varlib");
    // the cache must NOT be shadowed by an ephemeral emptyDir of the same name;
    // only the runtime socket dir stays emptyDir.
    expect(podSpec?.volumes?.find((v) => v.name === "varlib")).toBeUndefined();
    expect(
      podSpec?.volumes?.find((v) => v.name === "run")?.emptyDir,
    ).toBeDefined();
  });

  it("runs a single privileged engine replica with a stable name", () => {
    const sts = build();
    expect(sts.spec?.replicas).toBe(1);
    expect(sts.metadata?.name).toBe(
      "dagger-engine-abcdef00-1111-2222-3333-444455556666",
    );
    const container = sts.spec?.template.spec?.containers[0];
    expect(container?.image).toBe("registry.dagger.io/engine:v0.21.11");
    expect(container?.securityContext?.privileged).toBe(true);
  });

  it("hardens the privileged engine: no SA token, memory cap, engine config mounted", () => {
    const sts = build();
    const podSpec = sts.spec?.template.spec;
    // A privileged pod must not carry a usable API token next to sandbox code.
    expect(podSpec?.automountServiceAccountToken).toBe(false);

    const container = podSpec?.containers[0];
    // Resources mirror the dagger-runtime chart engine.
    expect(container?.resources?.requests?.cpu).toBe("2");
    expect(container?.resources?.requests?.memory).toBe("6Gi");
    expect(container?.resources?.limits?.memory).toBe("6Gi");

    // engine.json is mounted from the per-env ConfigMap (disables insecure root
    // capabilities + bounds the buildkit GC).
    expect(
      container?.volumeMounts?.find(
        (m) => m.mountPath === "/etc/dagger/engine.json",
      )?.subPath,
    ).toBe("engine.json");
    expect(
      podSpec?.volumes?.find((v) => v.name === "config")?.configMap?.name,
    ).toBe("dagger-engine-abcdef00-1111-2222-3333-444455556666-config");
  });

  it("caps sandbox memory in a per-engine cgroup and keeps the image entrypoint", () => {
    const engine = config.daggerRuntime.engine;
    const original = { ...engine };
    Object.assign(engine, { sandboxMemoryMaxBytes: 1234567 });
    try {
      const script = build().spec?.template.spec?.containers[0].command?.[2];
      const cgroup = "archestra-sandbox-abcdef00-1111-2222-3333-444455556666";
      // The configured ceiling reaches the cgroup verbatim; a stale or rounded
      // value would silently leave sandboxes bounded at the wrong number.
      expect(script).toContain(
        `echo 1234567 > /sys/fs/cgroup/${cgroup}/memory.max`,
      );
      // Named per engine, not shared: a privileged pod sees the host's cgroup
      // tree, so engines on one node would otherwise share a single budget.
      expect(script).toContain(`defaultCgroupParent = "/${cgroup}"`);
      // Buildkit only puts sandboxes there if pointed at it, and only reads
      // that from the legacy config file.
      expect(script).toContain("> /etc/dagger/engine.toml");
      // The image entrypoint has to be what ends up running: it delegates the
      // cgroup controllers this cap depends on and raises the open-file limit.
      expect(script).toContain("exec /usr/local/bin/dagger-entrypoint.sh");
      // A cluster that never delegates the memory controller must end up with
      // an unbounded engine rather than a crash-looping one, since engine
      // StatefulSets are created once and never reconciled afterwards.
      expect(script).toContain("archestra: sandbox memory is NOT capped");
      // ...and the retry has to be backgrounded to stay non-fatal: run inline,
      // it holds every engine on such a cluster for 60 sleeps before the
      // entrypoint starts.
      expect(script).toContain(") &");
      // memory.max does not bound swap, and this cgroup is not under kubepods,
      // so the kubelet's swap policy never reaches it — a runaway run would
      // swap past the ceiling instead of being killed.
      expect(script).toContain(
        `echo 0 > /sys/fs/cgroup/${cgroup}/memory.swap.max`,
      );
    } finally {
      Object.assign(engine, original);
    }
  });

  it("reaps the sandbox cgroup it created in the host tree", () => {
    const container = build().spec?.template.spec?.containers[0];
    // Created outside the pod's own tree, so it survives the pod unless the
    // pod removes it on the way out.
    expect(container?.lifecycle?.preStop?.exec?.command?.join(" ")).toContain(
      "rmdir /sys/fs/cgroup/archestra-sandbox-abcdef00-1111-2222-3333-444455556666",
    );
  });
});

describe("resolveEngineEffectivePolicy", () => {
  function resolve(target: {
    engineId: string;
    organizationId: string;
    networkPolicyOverride: unknown;
  }) {
    return (
      daggerEnvironmentRuntimeManager as unknown as {
        resolveEngineEffectivePolicy(
          t: unknown,
        ): Promise<{ source: string; policy: unknown }>;
      }
    ).resolveEngineEffectivePolicy(target);
  }

  it("inherits the restricted org default when the target carries no override", async () => {
    // Without threading the org default, a target with no override resolves to
    // the unrestricted built-in (source "built_in") and the engine egresses
    // freely. Asserting the real resolver returns the org default proves the wire.
    // This is the org-default engine's path (it always carries a null override).
    const defaultNetworkPolicy = { egressMode: "restricted" };
    vi.mocked(OrganizationModel.getDefaultNetworkPolicy).mockResolvedValue(
      defaultNetworkPolicy as never,
    );

    const result = await resolve({
      engineId: "abcdef00-1111-2222-3333-444455556666",
      organizationId: "org-1",
      networkPolicyOverride: null,
    });

    expect(result).toEqual({
      source: "organization_default",
      policy: defaultNetworkPolicy,
    });
  });

  it("uses the target's own override policy over the org default", async () => {
    const ownPolicy = { egressMode: "restricted", allowedDomains: ["a.test"] };
    vi.mocked(OrganizationModel.getDefaultNetworkPolicy).mockResolvedValue({
      egressMode: "off",
    } as never);

    const result = await resolve({
      engineId: "abcdef00-1111-2222-3333-444455556666",
      organizationId: "org-1",
      networkPolicyOverride: ownPolicy,
    });

    expect(result).toEqual({ source: "environment", policy: ownPolicy });
  });
});

describe("reconcileEnvironment — applyCustomPolicy upsert (AWS ApplicationNetworkPolicy)", () => {
  const ANP_COORDS = {
    group: "networking.k8s.aws",
    version: "v1alpha1",
    plural: "applicationnetworkpolicies",
  };
  // AWS provider + restricted egress with ≥1 domain routes
  // buildDaggerEgressPolicies to an ApplicationNetworkPolicy custom object.
  const awsCapabilities = {
    kubernetesNetworkPolicy: true,
    ciliumNetworkPolicy: false,
    gkeFqdnNetworkPolicy: false,
    awsApplicationNetworkPolicy: true,
    provider: "aws-application-network-policy",
    supportsFqdn: true,
    supportsHttpMethods: false,
    message: null,
  };
  const restrictedPolicy = {
    egressMode: "restricted",
    domainPreset: "none",
    allowedDomains: ["registry.npmjs.org"],
    allowedCidrs: [],
  };

  function makeFakeClients() {
    return {
      namespace: "test-ns",
      coreApi: {
        createNamespacedConfigMap: vi.fn().mockResolvedValue({}),
        replaceNamespacedConfigMap: vi.fn().mockResolvedValue({}),
      },
      appsApi: {
        createNamespacedStatefulSet: vi.fn().mockResolvedValue({}),
      },
      networkingApi: {
        createNamespacedNetworkPolicy: vi.fn().mockResolvedValue({}),
        deleteNamespacedNetworkPolicy: vi.fn().mockResolvedValue({}),
      },
      customObjectsApi: {
        deleteNamespacedCustomObject: vi.fn().mockResolvedValue({}),
        createNamespacedCustomObject: vi.fn().mockResolvedValue({}),
        patchNamespacedCustomObject: vi.fn().mockResolvedValue({}),
        replaceNamespacedCustomObject: vi.fn().mockResolvedValue({}),
      },
    };
  }

  let clients: ReturnType<typeof makeFakeClients>;

  beforeEach(() => {
    vi.clearAllMocks();
    clients = makeFakeClients();
    mockIsK8sConfigured.mockReturnValue(true);
    mockGetK8sNamespace.mockReturnValue("test-ns");
    vi.mocked(OrganizationModel.getDefaultNetworkPolicy).mockResolvedValue(
      null,
    );
    mockGetK8sCapabilities.mockResolvedValue({
      networkPolicy: awsCapabilities,
    } as never);
    mockGetClusterDnsIps.mockResolvedValue(["10.0.0.10"]);
    mockLoadKubeConfig.mockReturnValue({ kubeConfig: {} } as never);
    mockCreateK8sClients.mockReturnValue(clients as never);
  });

  function reconcile() {
    return reconcilePersistedEnvironment(
      makeEnv({
        namespace: "test-ns",
        networkPolicy: restrictedPolicy as never,
      }),
    );
  }

  it("creates the policy and does not patch or replace when it doesn't exist yet", async () => {
    await reconcile();

    expect(
      clients.customObjectsApi.createNamespacedCustomObject,
    ).toHaveBeenCalledTimes(1);
    expect(
      clients.customObjectsApi.createNamespacedCustomObject,
    ).toHaveBeenCalledWith(expect.objectContaining(ANP_COORDS));
    expect(
      clients.customObjectsApi.patchNamespacedCustomObject,
    ).not.toHaveBeenCalled();
    expect(
      clients.customObjectsApi.replaceNamespacedCustomObject,
    ).not.toHaveBeenCalled();
  });

  it("merge-patches (not PUT-replaces) when the policy already exists (409)", async () => {
    clients.customObjectsApi.createNamespacedCustomObject.mockRejectedValueOnce(
      {
        statusCode: 409,
      },
    );

    await reconcile();

    const createBody = clients.customObjectsApi.createNamespacedCustomObject
      .mock.calls[0][0].body as { metadata: { name: string } };
    const patchCalls =
      clients.customObjectsApi.patchNamespacedCustomObject.mock.calls;
    expect(patchCalls).toHaveLength(1);
    const [patchArgs, headerOptions] = patchCalls[0];
    expect(patchArgs).toEqual({
      ...ANP_COORDS,
      namespace: "test-ns",
      name: createBody.metadata.name,
      body: createBody,
    });
    // setHeaderOptions wraps the Content-Type in a `pre` middleware closure, so
    // the options object can't be compared by value; run the middleware against
    // a fake request to assert it sets the JSON merge-patch content type.
    const fakeRequest = { setHeaderParam: vi.fn() };
    (
      headerOptions as { middleware: { pre: (r: unknown) => unknown }[] }
    ).middleware[0].pre(fakeRequest);
    expect(fakeRequest.setHeaderParam).toHaveBeenCalledWith(
      "Content-Type",
      PatchStrategy.MergePatch,
    );
    expect(
      clients.customObjectsApi.replaceNamespacedCustomObject,
    ).not.toHaveBeenCalled();
  });

  it("propagates a non-conflict create error without patching or replacing", async () => {
    clients.customObjectsApi.createNamespacedCustomObject.mockRejectedValueOnce(
      {
        statusCode: 500,
      },
    );

    await expect(reconcile()).rejects.toMatchObject({ statusCode: 500 });

    expect(
      clients.customObjectsApi.patchNamespacedCustomObject,
    ).not.toHaveBeenCalled();
    expect(
      clients.customObjectsApi.replaceNamespacedCustomObject,
    ).not.toHaveBeenCalled();
  });
});

describe("reconcileOrganizationDefault", () => {
  const k8sCapabilities = {
    kubernetesNetworkPolicy: true,
    ciliumNetworkPolicy: false,
    gkeFqdnNetworkPolicy: false,
    awsApplicationNetworkPolicy: false,
    provider: "kubernetes-network-policy",
    supportsFqdn: false,
    supportsHttpMethods: false,
    message: null,
  };

  function makeFakeClients() {
    return {
      namespace: "test-ns",
      coreApi: {
        createNamespacedConfigMap: vi.fn().mockResolvedValue({}),
        replaceNamespacedConfigMap: vi.fn().mockResolvedValue({}),
        deleteNamespacedConfigMap: vi.fn().mockResolvedValue({}),
        deleteNamespacedPersistentVolumeClaim: vi.fn().mockResolvedValue({}),
        listNamespacedPod: vi.fn().mockResolvedValue({ items: [] }),
        deleteNamespacedPod: vi.fn().mockResolvedValue({}),
      },
      appsApi: {
        createNamespacedStatefulSet: vi.fn().mockResolvedValue({}),
        deleteNamespacedStatefulSet: vi.fn().mockResolvedValue({}),
        readNamespacedStatefulSet: vi.fn().mockRejectedValue({ code: 404 }),
      },
      networkingApi: {
        createNamespacedNetworkPolicy: vi.fn().mockResolvedValue({}),
        replaceNamespacedNetworkPolicy: vi.fn().mockResolvedValue({}),
        deleteNamespacedNetworkPolicy: vi.fn().mockResolvedValue({}),
      },
      customObjectsApi: {
        deleteNamespacedCustomObject: vi.fn().mockResolvedValue({}),
      },
    };
  }

  let clients: ReturnType<typeof makeFakeClients>;

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks retains implementations; do not inherit a prior test's
    // partial policy when Vitest shuffles the tests.
    vi.mocked(OrganizationModel.getDefaultNetworkPolicy).mockResolvedValue(
      null,
    );
    clients = makeFakeClients();
    mockIsK8sConfigured.mockReturnValue(true);
    mockGetK8sNamespace.mockReturnValue("release-ns");
    mockGetK8sCapabilities.mockResolvedValue({
      networkPolicy: k8sCapabilities,
    } as never);
    mockGetClusterDnsIps.mockResolvedValue(["10.0.0.10"]);
    mockLoadKubeConfig.mockReturnValue({ kubeConfig: {} } as never);
    mockCreateK8sClients.mockReturnValue(clients as never);
  });

  // isEnabled() gates on both the sandbox flag and Kubernetes being configured.
  // A disabled runtime that still reconciled would create a privileged engine
  // pod on a deployment that never opted into running untrusted code.
  it.each([
    ["the sandbox flag is off", { sandbox: false, k8s: true }],
    ["Kubernetes is not configured", { sandbox: true, k8s: false }],
  ])("provisions nothing when %s", async (_label, { sandbox, k8s }) => {
    const originalEnabled = config.skillsSandbox.enabled;
    (config.skillsSandbox as { enabled: boolean }).enabled = sandbox;
    mockIsK8sConfigured.mockReturnValue(k8s);
    try {
      // Both entry points must stay inert: an environment engine is as
      // privileged as the org-default one.
      await daggerEnvironmentRuntimeManager.reconcileOrganizationDefault(
        makeOrg({ id: "org-off" }),
      );
      await reconcilePersistedEnvironment(makeEnv({ namespace: "release-ns" }));
      expect(
        clients.appsApi.createNamespacedStatefulSet,
      ).not.toHaveBeenCalled();
      expect(clients.coreApi.createNamespacedConfigMap).not.toHaveBeenCalled();
      expect(
        clients.networkingApi.createNamespacedNetworkPolicy,
      ).not.toHaveBeenCalled();
    } finally {
      (config.skillsSandbox as { enabled: boolean }).enabled = originalEnabled;
    }
  });

  // Pod sandboxes run on no engine. They are held to the same egress policy,
  // and may only start once it is applied: the marker is what a pod mounts.
  describe("with pod sandboxes", () => {
    const original = config.daggerRuntime.backend;
    beforeEach(() => {
      (config.daggerRuntime as { backend: string }).backend = "pod";
    });
    afterEach(() => {
      (config.daggerRuntime as { backend: string }).backend = original;
    });

    it("applies the egress policy and its marker, and no engine", async () => {
      const environment = makeEnv({ namespace: "release-ns" });
      await reconcilePersistedEnvironment(environment);

      expect(
        clients.appsApi.createNamespacedStatefulSet,
      ).not.toHaveBeenCalled();
      // An engine from before the switch goes, with its config and cache.
      const engine = `dagger-engine-${environment.id}`;
      expect(clients.appsApi.deleteNamespacedStatefulSet).toHaveBeenCalledWith(
        expect.objectContaining({ name: engine, namespace: "release-ns" }),
      );
      expect(clients.coreApi.deleteNamespacedConfigMap).toHaveBeenCalledWith(
        expect.objectContaining({ name: `${engine}-config` }),
      );
      expect(
        clients.coreApi.deleteNamespacedPersistentVolumeClaim,
      ).toHaveBeenCalledWith(
        expect.objectContaining({ name: `varlib-${engine}-0` }),
      );
      expect(
        clients.networkingApi.createNamespacedNetworkPolicy,
      ).toHaveBeenCalled();
      expect(clients.coreApi.createNamespacedConfigMap).toHaveBeenCalledTimes(
        1,
      );
      expect(clients.coreApi.createNamespacedConfigMap).toHaveBeenCalledWith(
        expect.objectContaining({
          namespace: "release-ns",
          body: expect.objectContaining({
            metadata: expect.objectContaining({
              name: `code-sandbox-policy-${environment.id}`,
            }),
          }),
        }),
      );
      const policyApplied = Math.max(
        ...clients.networkingApi.createNamespacedNetworkPolicy.mock
          .invocationCallOrder,
      );
      const markerWritten =
        clients.coreApi.createNamespacedConfigMap.mock.invocationCallOrder[0];
      expect(markerWritten).toBeGreaterThan(policyApplied);
      // Spare pods start only now, with the policy that will hold them in place.
      expect(podSandboxBackend.prewarm).toHaveBeenCalledWith({
        environmentId: environment.id,
        namespace: "release-ns",
      });
    });

    it("writes no marker when the egress policy could not be applied", async () => {
      clients.networkingApi.createNamespacedNetworkPolicy.mockRejectedValue(
        new Error("admission webhook denied the request"),
      );
      await reconcilePersistedEnvironment(
        makeEnv({ namespace: "release-ns" }),
      ).catch(() => {});
      expect(clients.coreApi.createNamespacedConfigMap).not.toHaveBeenCalled();
      expect(podSandboxBackend.prewarm).not.toHaveBeenCalled();
    });

    it("ends an environment's sandbox pods before removing its egress policy", async () => {
      const environment = makeEnv({ namespace: "env-ns" });
      const sandboxPod = {
        items: [{ metadata: { name: "code-sandbox-abc" } }],
      };
      // Listed for deletion, still terminating once, then gone.
      clients.coreApi.listNamespacedPod
        .mockResolvedValueOnce(sandboxPod)
        .mockResolvedValueOnce(sandboxPod)
        .mockResolvedValue({ items: [] });
      await daggerEnvironmentRuntimeManager.teardownEnvironmentEngine(
        environment,
      );

      expect(clients.coreApi.deleteNamespacedConfigMap).toHaveBeenCalledWith(
        expect.objectContaining({
          name: `code-sandbox-policy-${environment.id}`,
          namespace: "env-ns",
        }),
      );
      expect(clients.coreApi.listNamespacedPod).toHaveBeenCalledWith(
        expect.objectContaining({
          namespace: "env-ns",
          labelSelector: `app=dagger-engine,dagger-environment-id=${environment.id},archestra.io/resource=code-sandbox`,
        }),
      );
      expect(clients.coreApi.deleteNamespacedPod).toHaveBeenCalledWith(
        expect.objectContaining({ name: "code-sandbox-abc" }),
      );
      const podRemoved =
        clients.coreApi.deleteNamespacedPod.mock.invocationCallOrder[0];
      const policyRemoved = Math.min(
        ...clients.networkingApi.deleteNamespacedNetworkPolicy.mock
          .invocationCallOrder,
      );
      expect(podRemoved).toBeLessThan(policyRemoved);
      // The policy goes only after the pod has left the listing.
      const lastListed = Math.max(
        ...clients.coreApi.listNamespacedPod.mock.invocationCallOrder,
      );
      expect(lastListed).toBeLessThan(policyRemoved);
    });

    it("keeps the egress policy while a sandbox pod has not exited", async () => {
      vi.useFakeTimers();
      try {
        const environment = makeEnv({ namespace: "env-ns" });
        clients.coreApi.listNamespacedPod.mockResolvedValue({
          items: [{ metadata: { name: "code-sandbox-abc" } }],
        });
        const teardown =
          daggerEnvironmentRuntimeManager.teardownEnvironmentEngine(
            environment,
          );
        await vi.advanceTimersByTimeAsync(40_000);
        await teardown;
        expect(
          clients.networkingApi.deleteNamespacedNetworkPolicy,
        ).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // A bring-your-own runner host serves every unbound run, so an org-default
  // engine would be a privileged pod nothing routes to. Per-environment engines
  // must keep being provisioned: bound agents run on their own engine so the
  // environment's egress policy still applies.
  it("provisions no org-default engine when a BYO runner host is set, but still provisions per-environment engines", async () => {
    const original = config.daggerRuntime.runnerHost;
    (config.daggerRuntime as { runnerHost?: string }).runnerHost =
      "tcp://byo:1234";
    try {
      const org = makeOrg({ id: "org-byo" });
      vi.mocked(OrganizationModel.getDefaultNetworkPolicy).mockResolvedValue(
        org.defaultNetworkPolicy as never,
      );

      await daggerEnvironmentRuntimeManager.reconcileOrganizationDefault(org);
      expect(
        clients.appsApi.createNamespacedStatefulSet,
      ).not.toHaveBeenCalled();
      expect(clients.coreApi.createNamespacedConfigMap).not.toHaveBeenCalled();

      await reconcilePersistedEnvironment(makeEnv({ namespace: "release-ns" }));
      expect(clients.appsApi.createNamespacedStatefulSet).toHaveBeenCalledTimes(
        1,
      );
    } finally {
      (config.daggerRuntime as { runnerHost?: string }).runnerHost = original;
    }
  });

  // Routing and provisioning must never disagree about where the engine lives:
  // both resolve the namespace through engineNamespace(), so an invalid stored
  // value sends the StatefulSet and the kube-pod:// target to the same fallback.
  it("provisions into the release namespace when the stored namespace is invalid, matching the routing target", async () => {
    const org = makeOrg({
      id: "org-bad",
      defaultEnvironmentNamespace: "Team-A",
    });
    vi.mocked(OrganizationModel.getDefaultNetworkPolicy).mockResolvedValue(
      org.defaultNetworkPolicy as never,
    );
    const target =
      daggerEnvironmentRuntimeManager.organizationDefaultTarget(org);

    await daggerEnvironmentRuntimeManager.reconcileOrganizationDefault(org);

    expect(target?.namespace).toBe("release-ns");
    expect(
      clients.appsApi.createNamespacedStatefulSet.mock.calls[0][0].namespace,
    ).toBe("release-ns");
    expect(
      clients.coreApi.createNamespacedConfigMap.mock.calls[0][0].namespace,
    ).toBe("release-ns");
  });

  it("provisions the derived engine + config in the org's namespace, applies the unrestricted floor when the org sets no policy", async () => {
    const org = makeOrg({
      id: "org-x",
      defaultEnvironmentNamespace: "team-ns",
      defaultNetworkPolicy: null,
    });
    vi.mocked(OrganizationModel.getDefaultNetworkPolicy).mockResolvedValue(
      org.defaultNetworkPolicy as never,
    );
    const engineId =
      daggerEnvironmentRuntimeManager.organizationDefaultTarget(
        org,
      )?.environmentId;

    await daggerEnvironmentRuntimeManager.reconcileOrganizationDefault(org);

    expect(clients.coreApi.createNamespacedConfigMap).toHaveBeenCalledTimes(1);
    const stsCall =
      clients.appsApi.createNamespacedStatefulSet.mock.calls[0][0];
    expect(stsCall.namespace).toBe("team-ns");
    expect(stsCall.body.metadata.name).toBe(`dagger-engine-${engineId}`);
    // With no org policy the engine still gets the unrestricted-egress floor every
    // per-env engine gets: public internet allowed, private/link-local/metadata
    // ranges blocked (the 0.0.0.0/0 rule carries an `except` list, not allow-all).
    const npBody = egressPolicyBodies(
      clients.networkingApi.createNamespacedNetworkPolicy,
    )[0];
    const publicRule = npBody.spec.egress.find(
      (r: { to?: { ipBlock?: { cidr: string } }[] }) =>
        r.to?.some((t) => t.ipBlock?.cidr === "0.0.0.0/0"),
    );
    expect(publicRule.to[0].ipBlock.except.length).toBeGreaterThan(0);
  });

  it("applies the org default egress policy to the default engine", async () => {
    const org = makeOrg({
      id: "org-y",
      defaultNetworkPolicy: {
        egressMode: "restricted",
        domainPreset: "none",
        allowedDomains: ["registry.npmjs.org"],
        allowedCidrs: [],
      },
    });
    vi.mocked(OrganizationModel.getDefaultNetworkPolicy).mockResolvedValue(
      org.defaultNetworkPolicy as never,
    );

    await daggerEnvironmentRuntimeManager.reconcileOrganizationDefault(org);

    expect(
      egressPolicyBodies(clients.networkingApi.createNamespacedNetworkPolicy),
    ).toHaveLength(1);
    // Assert the org's OWN restricted policy was applied, not the unrestricted
    // floor a null policy produces: the floor allows all public egress via a
    // 0.0.0.0/0-with-except rule, so a genuinely restricted policy must NOT carry
    // one — and must still have egress rules (it isn't a no-op).
    const npBody = egressPolicyBodies(
      clients.networkingApi.createNamespacedNetworkPolicy,
    )[0];
    expect(npBody.spec.egress.length).toBeGreaterThan(0);
    const hasPublicAllow = npBody.spec.egress.some(
      (r: { to?: { ipBlock?: { cidr: string } }[] }) =>
        r.to?.some((t) => t.ipBlock?.cidr === "0.0.0.0/0"),
    );
    expect(hasPublicAllow).toBe(false);
  });

  it("runs every engine in the dedicated engine namespace, closed to inbound traffic", async () => {
    const previous = {
      namespace: config.daggerRuntime.namespace,
      environmentNamespaces:
        config.orchestrator.kubernetes.environmentNamespaces,
    };
    (config.daggerRuntime as { namespace?: string }).namespace =
      "archestra-sandbox";
    config.orchestrator.kubernetes.environmentNamespaces = ["team-ns"];
    const order: string[] = [];
    clients.networkingApi.createNamespacedNetworkPolicy.mockImplementation(
      async ({ body }: { body: { metadata: { name: string } } }) => {
        order.push(`policy:${body.metadata.name}`);
        return {};
      },
    );
    clients.appsApi.createNamespacedStatefulSet.mockImplementation(async () => {
      order.push("statefulset");
      return {};
    });
    try {
      const env = makeEnv({ namespace: "team-ns" });
      expect(
        daggerEnvironmentRuntimeManager.environmentTargetForEnvironment(env)
          ?.namespace,
      ).toBe("archestra-sandbox");

      await reconcilePersistedEnvironment(env);

      expect(
        clients.appsApi.createNamespacedStatefulSet.mock.calls[0][0].namespace,
      ).toBe("archestra-sandbox");
      // The ingress deny lands before the engine can start.
      expect(order[0]).toBe("policy:dagger-engine-deny-ingress");
      expect(order.indexOf("statefulset")).toBeGreaterThan(0);
      const ingress =
        clients.networkingApi.createNamespacedNetworkPolicy.mock.calls[0][0];
      expect(ingress.namespace).toBe("archestra-sandbox");
      expect(ingress.body.spec).toEqual({
        podSelector: { matchLabels: { app: "dagger-engine" } },
        policyTypes: ["Ingress"],
        ingress: [],
      });
    } finally {
      (config.daggerRuntime as { namespace?: string }).namespace =
        previous.namespace;
      config.orchestrator.kubernetes.environmentNamespaces =
        previous.environmentNamespaces;
    }
  });

  it("tears down the old namespace's engine (StatefulSet, PVC, ConfigMap, policy) when the default namespace changes", async () => {
    const org = makeOrg({ id: "org-x", defaultEnvironmentNamespace: "new-ns" });

    await daggerEnvironmentRuntimeManager.teardownOrganizationDefaultEngine(
      org,
      "old-ns",
    );

    // Everything is deleted in the OLD namespace it moved away from.
    expect(mockCreateK8sClients).toHaveBeenCalledWith(
      expect.anything(),
      "old-ns",
    );
    expect(clients.appsApi.deleteNamespacedStatefulSet).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "old-ns" }),
    );
    // The Retain-policy cache PVC is `varlib-<statefulset>-0`; deleting the
    // StatefulSet alone would strand it.
    const pvcCall =
      clients.coreApi.deleteNamespacedPersistentVolumeClaim.mock.calls[0][0];
    expect(pvcCall.namespace).toBe("old-ns");
    expect(pvcCall.name).toMatch(/^varlib-.*-0$/);
    expect(clients.coreApi.deleteNamespacedConfigMap).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "old-ns" }),
    );
    expect(
      clients.networkingApi.deleteNamespacedNetworkPolicy,
    ).toHaveBeenCalledWith(expect.objectContaining({ namespace: "old-ns" }));
  });

  it("does not tear down when the namespace resolves to the same place (would delete the live engine)", async () => {
    // Both the previous and current values are invalid, so both fall back to the
    // release namespace — the engine never moved.
    const org = makeOrg({ id: "org-x", defaultEnvironmentNamespace: "Bad_NS" });

    await daggerEnvironmentRuntimeManager.teardownOrganizationDefaultEngine(
      org,
      "Also_Bad",
    );

    expect(clients.appsApi.deleteNamespacedStatefulSet).not.toHaveBeenCalled();
    expect(
      clients.coreApi.deleteNamespacedPersistentVolumeClaim,
    ).not.toHaveBeenCalled();
  });

  it("tears down nothing behind a BYO runner host (no org-default engine exists)", async () => {
    const original = config.daggerRuntime.runnerHost;
    (config.daggerRuntime as { runnerHost?: string }).runnerHost =
      "tcp://byo:1234";
    try {
      await daggerEnvironmentRuntimeManager.teardownOrganizationDefaultEngine(
        makeOrg({ id: "org-x", defaultEnvironmentNamespace: "new-ns" }),
        "old-ns",
      );
      expect(
        clients.appsApi.deleteNamespacedStatefulSet,
      ).not.toHaveBeenCalled();
    } finally {
      (config.daggerRuntime as { runnerHost?: string }).runnerHost = original;
    }
  });

  it("teardownEnvironmentEngine deletes the environment's engine in its namespace", async () => {
    await daggerEnvironmentRuntimeManager.teardownEnvironmentEngine(
      makeEnv({
        id: "abcdef00-1111-2222-3333-444455556666",
        namespace: "env-ns",
      }),
    );

    expect(mockCreateK8sClients).toHaveBeenCalledWith(
      expect.anything(),
      "env-ns",
    );
    expect(clients.appsApi.deleteNamespacedStatefulSet).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "env-ns" }),
    );
    const pvcCall =
      clients.coreApi.deleteNamespacedPersistentVolumeClaim.mock.calls[0][0];
    expect(pvcCall.namespace).toBe("env-ns");
    expect(pvcCall.name).toMatch(/^varlib-.*-0$/);
    expect(clients.coreApi.deleteNamespacedConfigMap).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "env-ns" }),
    );
    expect(
      clients.networkingApi.deleteNamespacedNetworkPolicy,
    ).toHaveBeenCalledWith(expect.objectContaining({ namespace: "env-ns" }));
  });

  // Unlike the org-default engine, a per-environment engine is provisioned even
  // behind a BYO runner host — so its teardown must run too, not short-circuit.
  it("teardownEnvironmentEngine tears down even behind a BYO runner host", async () => {
    const original = config.daggerRuntime.runnerHost;
    (config.daggerRuntime as { runnerHost?: string }).runnerHost =
      "tcp://byo:1234";
    try {
      await daggerEnvironmentRuntimeManager.teardownEnvironmentEngine(
        makeEnv({ namespace: "env-ns" }),
      );
      expect(clients.appsApi.deleteNamespacedStatefulSet).toHaveBeenCalled();
    } finally {
      (config.daggerRuntime as { runnerHost?: string }).runnerHost = original;
    }
  });

  it("teardownEnvironmentEngine no-ops when the runtime is disabled", async () => {
    const originalEnabled = config.skillsSandbox.enabled;
    (config.skillsSandbox as { enabled: boolean }).enabled = false;
    try {
      await daggerEnvironmentRuntimeManager.teardownEnvironmentEngine(
        makeEnv({ namespace: "env-ns" }),
      );
      expect(
        clients.appsApi.deleteNamespacedStatefulSet,
      ).not.toHaveBeenCalled();
    } finally {
      (config.skillsSandbox as { enabled: boolean }).enabled = originalEnabled;
    }
  });

  // If the engine pod can't be removed, its egress policy must stay — pruning it
  // would leave a running privileged pod egressing unrestricted.
  it("keeps the egress policy when the StatefulSet delete fails", async () => {
    clients.appsApi.deleteNamespacedStatefulSet.mockRejectedValueOnce(
      new Error("apiserver unavailable"),
    );

    await daggerEnvironmentRuntimeManager.teardownEnvironmentEngine(
      makeEnv({ namespace: "env-ns" }),
    );

    expect(
      clients.networkingApi.deleteNamespacedNetworkPolicy,
    ).not.toHaveBeenCalled();
    expect(
      clients.customObjectsApi.deleteNamespacedCustomObject,
    ).not.toHaveBeenCalled();
  });

  it("runs an agent with its own policy on its own engine in its environment's namespace, under the agent's policy", async () => {
    const [environment] = await db
      .insert(schema.environmentsTable)
      .values({
        organizationId: testOrganizationId,
        name: "Agent engine env",
        namespace: "env-ns",
        networkPolicy: {
          egressMode: "unrestricted",
          domainPreset: "none",
          allowedDomains: [],
          allowedCidrs: [],
        },
      })
      .returning();
    const agent = await insertAgent({
      environmentId: environment.id,
      networkPolicy: OFF_POLICY,
    });
    const target = daggerEnvironmentRuntimeManager.agentTarget({
      id: agent.id,
      namespace: environment.namespace,
    });

    await daggerEnvironmentRuntimeManager.reconcileAgent(agent.id);

    // A distinct, stable engine: never the environment's own engine id.
    expect(target?.environmentId).not.toBe(environment.id);
    expect(target?.environmentId).not.toBe(agent.id);
    expect(isUuid(target?.environmentId ?? "")).toBe(true);
    expect(target?.namespace).toBe("env-ns");
    const stsCall =
      clients.appsApi.createNamespacedStatefulSet.mock.calls[0][0];
    expect(stsCall.namespace).toBe("env-ns");
    expect(stsCall.body.metadata.name).toBe(
      `dagger-engine-${target?.environmentId}`,
    );
    // The agent blocks all egress although its environment allows it all: no
    // rule opens the public internet.
    const npBody = egressPolicyBodies(
      clients.networkingApi.createNamespacedNetworkPolicy,
    )[0];
    const hasPublicAllow = (npBody.spec.egress ?? []).some(
      (r: { to?: { ipBlock?: { cidr: string } }[] }) =>
        r.to?.some((t) => t.ipBlock?.cidr === "0.0.0.0/0"),
    );
    expect(hasPublicAllow).toBe(false);
  });

  it("removes an agent's engine once its policy is cleared to inherit the environment's", async () => {
    const agent = await insertAgent({ networkPolicy: OFF_POLICY });
    await db
      .update(schema.agentsTable)
      .set({ networkPolicy: null })
      .where(eq(schema.agentsTable.id, agent.id));

    await daggerEnvironmentRuntimeManager.reconcileAgent(agent.id);

    expect(clients.appsApi.createNamespacedStatefulSet).not.toHaveBeenCalled();
    const engineId = daggerEnvironmentRuntimeManager.agentTarget({
      id: agent.id,
      namespace: null,
    })?.environmentId;
    expect(clients.appsApi.deleteNamespacedStatefulSet).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: "release-ns",
        name: `dagger-engine-${engineId}`,
      }),
    );
  });

  it("runs an unbound agent's own engine in the organization's default namespace", async () => {
    vi.mocked(OrganizationModel.getDefaultNetworkPolicy).mockResolvedValue(
      null as never,
    );
    await db
      .update(schema.organizationsTable)
      .set({ defaultEnvironmentNamespace: "team-ns" })
      .where(eq(schema.organizationsTable.id, testOrganizationId));
    const agent = await insertAgent({
      networkPolicy: {
        egressMode: "restricted",
        domainPreset: "none",
        allowedDomains: ["a.dev"],
        allowedCidrs: [],
      },
    });

    await daggerEnvironmentRuntimeManager.reconcileAgent(agent.id);

    expect(
      clients.appsApi.createNamespacedStatefulSet.mock.calls[0][0].namespace,
    ).toBe("team-ns");
    // It left the release namespace, where it does not belong.
    expect(clients.appsApi.deleteNamespacedStatefulSet).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "release-ns" }),
    );
  });
});

describe("engine scheduling", () => {
  const platformPod = {
    spec: {
      nodeSelector: { "node-pool": "archestra" },
      tolerations: [
        {
          key: "dedicated",
          operator: "Equal",
          value: "archestra",
          effect: "NoSchedule",
        },
      ],
    },
  };

  function makeFakeClients() {
    return {
      coreApi: {
        readNamespacedPod: vi.fn().mockResolvedValue(platformPod),
        createNamespacedConfigMap: vi.fn().mockResolvedValue({}),
      },
      appsApi: {
        createNamespacedStatefulSet: vi.fn().mockResolvedValue({}),
      },
      networkingApi: {
        createNamespacedNetworkPolicy: vi.fn().mockResolvedValue({}),
        deleteNamespacedNetworkPolicy: vi.fn().mockResolvedValue({}),
      },
      customObjectsApi: {
        deleteNamespacedCustomObject: vi.fn().mockResolvedValue({}),
      },
    };
  }

  let clients: ReturnType<typeof makeFakeClients>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetPlatformNodeSelectorCache();
    resetPlatformTolerationsCache();
    vi.stubEnv("POD_NAME", "archestra-platform-0");
    vi.stubEnv("POD_NAMESPACE", "platform-ns");
    clients = makeFakeClients();
    mockIsK8sConfigured.mockReturnValue(true);
    mockGetK8sNamespace.mockReturnValue("release-ns");
    mockGetK8sCapabilities.mockResolvedValue({
      networkPolicy: {
        kubernetesNetworkPolicy: true,
        ciliumNetworkPolicy: false,
        gkeFqdnNetworkPolicy: false,
        awsApplicationNetworkPolicy: false,
        provider: "kubernetes-network-policy",
        supportsFqdn: false,
        supportsHttpMethods: false,
        message: null,
      },
    } as never);
    mockGetClusterDnsIps.mockResolvedValue(["10.0.0.10"]);
    mockLoadKubeConfig.mockReturnValue({ kubeConfig: {} } as never);
    mockCreateK8sClients.mockReturnValue(clients as never);
    vi.mocked(OrganizationModel.getDefaultNetworkPolicy).mockResolvedValue(
      null as never,
    );
  });

  function engineTemplateSpec(): k8s.V1PodSpec | undefined {
    return clients.appsApi.createNamespacedStatefulSet.mock.calls[0][0].body
      .spec.template.spec;
  }

  // A platform pinned to a tainted node pool would otherwise leave its engines
  // Pending (no toleration) or scheduled onto nodes outside that pool.
  it("inherits the platform pod's nodeSelector and tolerations", async () => {
    await reconcilePersistedEnvironment(makeEnv({ namespace: "env-ns" }));

    expect(clients.coreApi.readNamespacedPod).toHaveBeenCalledWith({
      name: "archestra-platform-0",
      namespace: "platform-ns",
    });
    const spec = engineTemplateSpec();
    expect(spec?.nodeSelector).toEqual({ "node-pool": "archestra" });
    expect(spec?.tolerations).toEqual(platformPod.spec.tolerations);
  });

  it("uses the configured engine node selector instead of the platform's", async () => {
    const engine = config.daggerRuntime.engine;
    const original = engine.nodeSelector;
    engine.nodeSelector = { "archestra-sandbox": "true" };
    try {
      await reconcilePersistedEnvironment(makeEnv({ namespace: "env-ns" }));
    } finally {
      engine.nodeSelector = original;
    }

    const spec = engineTemplateSpec();
    expect(spec?.nodeSelector).toEqual({ "archestra-sandbox": "true" });
    expect(spec?.tolerations).toEqual([
      {
        key: "archestra-sandbox",
        operator: "Equal",
        value: "true",
        effect: "NoSchedule",
      },
    ]);
  });

  it("still provisions the engine with default scheduling when the platform pod can't be read", async () => {
    clients.coreApi.readNamespacedPod.mockRejectedValueOnce(
      new Error("forbidden"),
    );

    await reconcilePersistedEnvironment(makeEnv({ namespace: "env-ns" }));

    const spec = engineTemplateSpec();
    expect(spec?.nodeSelector).toBeUndefined();
    expect(spec?.tolerations).toBeUndefined();
  });
});
