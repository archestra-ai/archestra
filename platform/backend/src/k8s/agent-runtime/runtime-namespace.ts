import config from "@/config";
import { workloadNamespaces } from "@/k8s/workload-namespaces";

/**
 * The namespace an Agent's runtime pods (runs and warm spares) live in. The
 * Agent's own namespace wins; then its Environment's; then the
 * organization's namespace for agent runs, which keeps runs apart from MCP
 * servers; then the organization's default Environment namespace; then the
 * orchestrator namespace. Launches and the warm pool share it, or a launch
 * could never claim a spare.
 */
export function resolveAgentRuntimeNamespace(
  params: AgentRuntimeNamespaceSources,
): string {
  return (
    params.agentNamespace ??
    params.environmentNamespace ??
    params.organizationRuntimeNamespace ??
    params.organizationNamespace ??
    config.orchestrator.kubernetes.namespace
  );
}

/**
 * The namespace `resolveAgentRuntimeNamespace` returns when it is the Agent's
 * own or the organization's for agent runs, and the deployment no longer
 * lists it; null otherwise. A run must not start there: the operator may be
 * retiring the namespace, and the platform may hold no permissions in it.
 */
export function unlistedAgentRuntimeNamespace(
  params: AgentRuntimeNamespaceSources,
): string | null {
  const chosen =
    params.agentNamespace ??
    (params.environmentNamespace ? null : params.organizationRuntimeNamespace);
  return chosen && !workloadNamespaces().includes(chosen) ? chosen : null;
}

export type AgentRuntimeNamespaceSources = {
  agentNamespace?: string | null;
  environmentNamespace?: string | null;
  organizationRuntimeNamespace?: string | null;
  organizationNamespace?: string | null;
};
