import type * as k8s from "@kubernetes/client-node";
import config from "@/config";
import { ApiError } from "@/types/api";
import type { NodePlacement } from "@/types/node-placement";

/**
 * The declared node placement with this name (Helm
 * orchestrator.kubernetes.nodePlacements), or undefined when the deployment
 * declares none by that name.
 */
export function findNodePlacement(name: string): NodePlacement | undefined {
  return config.orchestrator.kubernetes.nodePlacements.find(
    (placement) => placement.name === name,
  );
}

/**
 * The node placement an Environment's pods run on, or null when it names none
 * and keeps the deployment's default scheduling. An Environment that names a
 * placement the deployment no longer declares is refused: running its pods on
 * the default nodes would quietly undo the isolation the placement was for.
 */
export function resolveEnvironmentNodePlacement(
  environment: { name: string; placement: string | null } | null | undefined,
): NodePlacement | null {
  if (!environment?.placement) return null;
  const placement = findNodePlacement(environment.placement);
  if (!placement) {
    throw new ApiError(
      409,
      `The environment "${environment.name}" runs on the node pool "${environment.placement}", which this deployment does not declare. Choose another node pool for the environment, or ask the deployment operator to declare it again.`,
    );
  }
  return placement;
}

/**
 * Refuse a node pool name the deployment does not declare, naming the ones it
 * does. Null (the deployment default) always passes.
 */
export function assertNodePlacementDeclared(
  name: string | null | undefined,
): void {
  if (name == null || findNodePlacement(name)) return;
  const declared = config.orchestrator.kubernetes.nodePlacements.map(
    (placement) => placement.name,
  );
  throw new ApiError(
    400,
    declared.length > 0
      ? `"${name}" is not a node pool of this deployment. Choose one of: ${declared.join(", ")}.`
      : `"${name}" is not a node pool of this deployment, which declares none.`,
  );
}

/**
 * Put a pod on a node placement: its nodeSelector entries (over any the pod
 * already has under the same keys), their tolerations beside the pod's own,
 * and its RuntimeClass when the placement names one.
 */
export function applyNodePlacement(
  pod: k8s.V1PodSpec,
  placement: NodePlacement,
): void {
  pod.nodeSelector = { ...pod.nodeSelector, ...placement.nodeSelector };
  const tolerations = pod.tolerations ?? [];
  pod.tolerations = [
    ...tolerations,
    ...nodeSelectorTolerations(placement.nodeSelector).filter(
      (wanted) =>
        !tolerations.some(
          (existing) =>
            existing.key === wanted.key &&
            existing.operator === wanted.operator &&
            existing.value === wanted.value &&
            existing.effect === wanted.effect,
        ),
    ),
  ];
  if (placement.runtimeClassName) {
    pod.runtimeClassName = placement.runtimeClassName;
  }
}

// === Internal helpers ===

/**
 * The tolerations that go with a placement's nodeSelector: one NoSchedule
 * toleration per entry, so a pool tainted with the same pairs admits exactly
 * the pods steered onto it. The same convention Agent Runtime pods follow.
 */
function nodeSelectorTolerations(
  nodeSelector: Record<string, string>,
): k8s.V1Toleration[] {
  return Object.entries(nodeSelector).map(([key, value]) => ({
    key,
    operator: "Equal",
    value,
    effect: "NoSchedule",
  }));
}
