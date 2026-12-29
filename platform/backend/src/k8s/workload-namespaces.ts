import config from "@/config";
import { ApiError } from "@/types/api";

/**
 * The namespaces the deployment lets the platform run workloads in: the
 * orchestrator's own, those the operator lists for environments (Helm
 * orchestrator.kubernetes.rbac.environmentNamespaces), and the one the
 * deprecated ARCHESTRA_AGENT_RUNTIME_K8S_NAMESPACE names. The chart grants
 * the platform's service account its permissions in exactly these.
 */
export function workloadNamespaces(): string[] {
  return [
    ...new Set(
      [
        config.orchestrator.kubernetes.namespace,
        ...config.orchestrator.kubernetes.environmentNamespaces,
        config.agentRuntime.namespace,
      ].filter((namespace): namespace is string => Boolean(namespace)),
    ),
  ];
}

/**
 * Refuse a namespace the deployment does not list, naming the ones it does.
 * Null (follow the next default) always passes.
 */
export function assertWorkloadNamespaceListed(
  namespace: string | null | undefined,
): void {
  if (namespace == null || workloadNamespaces().includes(namespace)) return;
  throw new ApiError(
    400,
    `"${namespace}" is not a namespace this deployment lets the platform use. Choose one of: ${workloadNamespaces().join(", ")}.`,
  );
}
