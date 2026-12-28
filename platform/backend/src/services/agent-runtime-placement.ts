import { userHasPermission } from "@/auth";
import { assertNodePlacementDeclared } from "@/k8s/environment-node-placement";
import mcpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";
import { assertWorkloadNamespaceListed } from "@/k8s/workload-namespaces";
import { ApiError } from "@/types";

// === Public API ===

/**
 * An agent's own namespace and node pool replace its environment's, so they
 * can move its runs off the nodes an environment administrator chose.
 * Writing either therefore takes the permission to update environments, and
 * the value must be one the deployment declares. A field left out, or sent
 * unchanged, is not checked, so an agent keeps saving after the operator
 * removes its node pool.
 */
export async function assertCanWriteAgentRuntimePlacement(params: {
  userId: string;
  organizationId: string;
  before: AgentRuntimePlacementFields | null;
  after: AgentRuntimePlacementFields;
}): Promise<void> {
  const { before, after } = params;
  const namespaceChanged =
    after.runtimeNamespace !== undefined &&
    after.runtimeNamespace !== (before?.runtimeNamespace ?? null);
  const placementChanged =
    after.runtimePlacement !== undefined &&
    after.runtimePlacement !== (before?.runtimePlacement ?? null);
  if (!namespaceChanged && !placementChanged) return;
  if (
    !(await userHasPermission(
      params.userId,
      params.organizationId,
      "environment",
      "update",
    ))
  ) {
    throw new ApiError(
      403,
      "Setting an agent's own namespace or node pool requires permission to update environments.",
    );
  }
  if (namespaceChanged && after.runtimeNamespace) {
    assertWorkloadNamespaceListed(after.runtimeNamespace);
    if (mcpServerRuntimeManager.isEnabled) {
      try {
        await mcpServerRuntimeManager.validateNamespace(after.runtimeNamespace);
      } catch (err) {
        throw new ApiError(
          400,
          err instanceof Error ? err.message : "Namespace validation failed",
        );
      }
    }
  }
  if (placementChanged) assertNodePlacementDeclared(after.runtimePlacement);
}

export type AgentRuntimePlacementFields = {
  runtimeNamespace?: string | null;
  runtimePlacement?: string | null;
};
