import type * as k8s from "@kubernetes/client-node";
import config from "@/config";
import {
  fetchPlatformPodNodeSelector,
  fetchPlatformPodTolerations,
} from "@/k8s/mcp-server-runtime/k8s-deployment";
import {
  createK8sClients,
  getK8sNamespace,
  loadKubeConfig,
} from "@/k8s/shared";

export interface EngineScheduling {
  nodeSelector: k8s.V1PodSpec["nodeSelector"] | null;
  tolerations: k8s.V1Toleration[] | null;
}

// Engines land where the platform runs unless an operator names a pool of
// their own, matching MCP server pods. Without this, a platform pinned to a
// tainted pool leaves its engines Pending (no toleration) or on nodes outside
// that pool (no selector). The platform pod lookup is cached and never
// throws; a failed lookup falls back to default scheduling.
export async function resolveEngineScheduling(): Promise<EngineScheduling> {
  const override = config.daggerRuntime.engine.nodeSelector;
  if (Object.keys(override).length > 0) {
    return {
      nodeSelector: override,
      tolerations: Object.entries(override).map(([key, value]) => ({
        key,
        operator: "Equal",
        value,
        effect: "NoSchedule",
      })),
    };
  }
  const platformNamespace = process.env.POD_NAMESPACE || getK8sNamespace();
  const { kubeConfig } = loadKubeConfig();
  const { coreApi } = createK8sClients(kubeConfig, platformNamespace);
  return {
    nodeSelector: await fetchPlatformPodNodeSelector(
      coreApi,
      platformNamespace,
    ),
    tolerations: await fetchPlatformPodTolerations(coreApi, platformNamespace),
  };
}

/** A pod spec's placement fields, for sandbox pods and their store. */
export async function sandboxScheduling(): Promise<
  Pick<k8s.V1PodSpec, "nodeSelector" | "tolerations">
> {
  const { nodeSelector, tolerations } = await resolveEngineScheduling();
  return {
    ...(nodeSelector && Object.keys(nodeSelector).length > 0
      ? { nodeSelector }
      : {}),
    ...(tolerations && tolerations.length > 0 ? { tolerations } : {}),
  };
}
