import type * as k8s from "@kubernetes/client-node";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { McpServer } from "@/types";
import type K8sDeployment from "./k8s-deployment";
import { KubernetesRuntimeBackend } from "./kubernetes-backend";
import type { PlacementRows, WorkloadLease } from "./runtime-backend";

const readCapabilities = vi.hoisted(() => vi.fn());
const ensureBaseline = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock("@/k8s/capabilities", () => ({
  getK8sCapabilitiesFromApi: readCapabilities,
}));
vi.mock("./egress-baseline", () => ({
  ensureEgressBaselineNetworkPolicy: ensureBaseline,
}));

describe("KubernetesRuntimeBackend network policy dialect", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Discovery that changes its mind between two readings.
    readCapabilities
      .mockResolvedValueOnce({ networkPolicy: { provider: "first" } })
      .mockResolvedValue({ networkPolicy: { provider: "second" } });
  });

  test("a namespace's baseline uses the reading its server was created with", async () => {
    const backend = createBackend();
    const deployment = await backend.createWorkload(workloadParams());
    vi.spyOn(deployment, "applyK8sNetworkPolicy").mockResolvedValue(undefined);

    await backend.applyNetworkPolicy(deployment, lease);

    expect(dialectOf(deployment)).toBe("first");
    expect(ensureBaseline.mock.calls[0][0].capabilities).toEqual({
      provider: "first",
    });
  });

  test("servers of one startup share a reading", async () => {
    const backend = createBackend();
    const known: PlacementRows = {
      environmentsById: new Map(),
      organizationsById: new Map(),
    };

    const deployments = await Promise.all([
      backend.createWorkload({ ...workloadParams(), known }),
      backend.createWorkload({ ...workloadParams(), known }),
    ]);

    expect(deployments.map(dialectOf)).toEqual(["first", "first"]);
  });
});

const lease: WorkloadLease = {
  assertOwned: async () => {},
  runFencedMutation: (fn) => fn(undefined as never),
};

function createBackend() {
  const backend = new KubernetesRuntimeBackend({
    onWorkloadsChanged: () => {},
    removeFromPlacement: async () => {},
  });
  Object.assign(backend, {
    k8sApi: {} as k8s.CoreV1Api,
    k8sAppsApi: {},
    k8sNetworkingApi: {},
    k8sCustomObjectsApi: {},
    k8sAttach: {},
    k8sLog: {},
    k8sExec: {},
  });
  return backend;
}

function workloadParams() {
  return {
    mcpServer: { id: "server-1", name: "server" } as McpServer,
    catalogItem: null,
    placement: "servers",
    effectiveNetworkPolicy: null,
  };
}

function dialectOf(deployment: K8sDeployment) {
  return deployment.networkPolicyCapabilities?.provider;
}
