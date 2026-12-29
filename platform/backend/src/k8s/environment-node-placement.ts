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

/** Where a pod's node pool was chosen, most specific first. */
export type NodePlacementChoice =
  | { from: "agent"; name: string }
  | { from: "environment"; name: string; environmentName: string }
  | { from: "organization"; name: string };

/**
 * The node pool an Agent Runtime pod runs on: the Agent's own, then its
 * Environment's, then the organization's default for agent runs (for a
 * privileged run, its default for privileged runs first). Null when nobody
 * chose one.
 */
export function chooseAgentRunNodePlacement(params: {
  privileged: boolean;
  agentPlacement?: string | null;
  environment?: { name: string; placement: string | null } | null;
  organization?: {
    agentRuntimePlacement: string | null;
    agentRuntimePrivilegedPlacement: string | null;
  } | null;
}): NodePlacementChoice | null {
  if (params.agentPlacement) {
    return { from: "agent", name: params.agentPlacement };
  }
  const fromEnvironment = environmentChoice(params.environment);
  if (fromEnvironment) return fromEnvironment;
  const name =
    (params.privileged
      ? params.organization?.agentRuntimePrivilegedPlacement
      : null) ?? params.organization?.agentRuntimePlacement;
  return name ? { from: "organization", name } : null;
}

/**
 * The node pool a self-hosted MCP server's pod runs on: its Environment's,
 * then the organization's default for MCP servers. Null when nobody chose
 * one, which keeps the platform pod's scheduling.
 */
export function chooseMcpServerNodePlacement(params: {
  environment?: { name: string; placement: string | null } | null;
  organization?: { mcpServerPlacement: string | null } | null;
}): NodePlacementChoice | null {
  const fromEnvironment = environmentChoice(params.environment);
  if (fromEnvironment) return fromEnvironment;
  const name = params.organization?.mcpServerPlacement;
  return name ? { from: "organization", name } : null;
}

/**
 * The declared node placement behind a choice, or null when nothing was
 * chosen. A choice the deployment no longer declares is refused: running the
 * pod on the default nodes would quietly undo the isolation the node pool
 * was for.
 */
export function resolveNodePlacement(
  choice: NodePlacementChoice | null,
): NodePlacement | null {
  if (!choice) return null;
  const placement = findNodePlacement(choice.name);
  if (!placement) {
    throw new ApiError(
      409,
      `${undeclaredSubject(choice)} the node pool "${choice.name}", which this deployment does not declare. ${undeclaredRemedy(choice)}, or ask the deployment operator to declare it again.`,
    );
  }
  return placement;
}

/** Who chose a node pool, for a sentence that names it. */
export function describeNodePlacementChoice(
  choice: NodePlacementChoice,
): string {
  switch (choice.from) {
    case "agent":
      return `its own node pool "${choice.name}"`;
    case "environment":
      return `the node pool "${choice.name}" of its environment "${choice.environmentName}"`;
    case "organization":
      return `the organization's default node pool "${choice.name}"`;
  }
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

function environmentChoice(
  environment: { name: string; placement: string | null } | null | undefined,
): NodePlacementChoice | null {
  return environment?.placement
    ? {
        from: "environment",
        name: environment.placement,
        environmentName: environment.name,
      }
    : null;
}

function undeclaredSubject(choice: NodePlacementChoice): string {
  switch (choice.from) {
    case "agent":
      return "This Agent runs on";
    case "environment":
      return `The environment "${choice.environmentName}" runs on`;
    case "organization":
      return "The organization's default is";
  }
}

function undeclaredRemedy(choice: NodePlacementChoice): string {
  switch (choice.from) {
    case "agent":
      return "Choose another node pool for the Agent";
    case "environment":
      return "Choose another node pool for the environment";
    case "organization":
      return "Choose another default node pool in the environment settings";
  }
}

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
