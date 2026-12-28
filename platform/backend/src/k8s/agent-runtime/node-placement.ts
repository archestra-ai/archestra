import config from "@/config";
import type { NodePlacement } from "@/types/node-placement";

/**
 * The nodeSelector an Agent Runtime pod gets. In an Environment that names a
 * node placement, the placement's selector replaces the deployment-wide ones
 * below, for privileged and unprivileged runs alike. A privileged run (nested
 * Docker, node-level access) goes to ARCHESTRA_AGENT_RUNTIME_PRIVILEGED_NODE_SELECTOR
 * when it is set, so it can land on a dedicated tainted pool away from
 * unprivileged runs; otherwise every run uses ARCHESTRA_AGENT_RUNTIME_NODE_SELECTOR.
 * The manifest turns each pair into a matching NoSchedule toleration.
 * Launches and the warm pool share this, or a launch could never claim a spare.
 */
export function resolveAgentRuntimeNodeSelector(params: {
  privileged: boolean;
  /** The node placement of the Agent's Environment, when it names one. */
  placement?: NodePlacement | null;
}): Record<string, string> {
  if (params.placement) return params.placement.nodeSelector;
  const { nodeSelector, privilegedNodeSelector } = config.agentRuntime;
  if (params.privileged && Object.keys(privilegedNodeSelector).length > 0) {
    return privilegedNodeSelector;
  }
  return nodeSelector;
}

/**
 * The RuntimeClass an Agent Runtime pod gets. In an Environment that names a
 * node placement, the placement's class replaces the deployment-wide one; a
 * placement without a class runs on the default runtime. A VM runtime such as Kata
 * Containers hosts a privileged container inside its own VM, so a privileged
 * run keeps the class and its nested Docker stays off the node's kernel.
 * gVisor cannot host a privileged container, so a privileged run on a gVisor
 * class keeps the node's default runtime instead. gVisor is recognized by the
 * class name (`gvisor`, or its handler's name `runsc`): reading the class's
 * handler would need a cluster-wide permission the platform does not have.
 * Launches and the warm pool share this, or a launch could never claim a spare.
 */
export function resolveAgentRuntimeClassName(params: {
  privileged: boolean;
  /** The node placement of the Agent's Environment, when it names one. */
  placement?: NodePlacement | null;
}): string | undefined {
  const runtimeClassName = params.placement
    ? params.placement.runtimeClassName
    : config.agentRuntime.runtimeClassName;
  if (!runtimeClassName) return undefined;
  if (params.privileged && GVISOR_CLASS_NAME.test(runtimeClassName)) {
    return undefined;
  }
  return runtimeClassName;
}

// === Internal helpers ===

const GVISOR_CLASS_NAME = /gvisor|runsc/i;
