import type { NodePlacement } from "@/types/node-placement";

/**
 * The nodeSelector an Agent Runtime pod gets: its node placement's (see
 * resolveAgentRunNodePlacement), or none, which schedules the run like any
 * other pod. The manifest turns each pair into a matching NoSchedule
 * toleration. Launches and the warm pool share this, or a launch could never
 * claim a spare.
 */
export function resolveAgentRuntimeNodeSelector(params: {
  placement: NodePlacement | null;
}): Record<string, string> {
  return params.placement?.nodeSelector ?? {};
}

/**
 * The RuntimeClass an Agent Runtime pod gets: its node placement's, or the
 * cluster's default runtime. A VM runtime such as Kata Containers hosts a
 * privileged container inside its own VM, so a privileged run keeps the
 * class and its nested Docker stays off the node's kernel. gVisor cannot
 * host a privileged container, so a privileged run on a gVisor class keeps
 * the node's default runtime instead. gVisor is recognized by the class name
 * (`gvisor`, or its handler's name `runsc`): reading the class's handler
 * would need a cluster-wide permission the platform does not have.
 * Launches and the warm pool share this, or a launch could never claim a spare.
 */
export function resolveAgentRuntimeClassName(params: {
  privileged: boolean;
  placement: NodePlacement | null;
}): string | undefined {
  const runtimeClassName = params.placement?.runtimeClassName;
  if (!runtimeClassName) return undefined;
  if (params.privileged && GVISOR_CLASS_NAME.test(runtimeClassName)) {
    return undefined;
  }
  return runtimeClassName;
}

// === Internal helpers ===

const GVISOR_CLASS_NAME = /gvisor|runsc/i;
