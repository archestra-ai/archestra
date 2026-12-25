import { stripVTControlCharacters } from "node:util";
import type { V1Pod } from "@kubernetes/client-node";
import type { AgentRunFailureCode } from "@/services/agent-runtime/run-failure";
import { AGENT_RUNTIME_TIER_ENV } from "@/services/agent-runtime/runtime-contract";
import {
  formatLimitGibibytes,
  MEMORY_KILL_NEXT_STEP,
  parseMemoryQuantity,
} from "./memory-kill";
import {
  AGENT_RUNTIME_WORKSPACE_FULL_EXIT_CODE,
  workspaceExitExplanation,
} from "./workspace-exit";

const TRUNCATED = "… (truncated)";

/** Preserve the failed pod's diagnostics before its workspace is cleaned up. */
export function describeAgentRuntimePodFailure(
  pod: V1Pod | null,
  namespace: string,
  sandboxCondition?: { reason?: string; message?: string },
): string | null {
  if (pod?.status?.phase !== "Failed") return null;

  // A container the kernel killed for memory is said first, in plain words:
  // it is the most common pod failure and the one a reader can act on.
  const explanations: string[] = [];
  const details: string[] = [];
  const reason = diagnosticText(pod.status.reason);
  const message = diagnosticText(pod.status.message);
  if (reason) details.push(`Reason: ${reason}`);
  if (message) details.push(message);

  for (const [kind, statuses] of [
    ["Init container", pod.status.initContainerStatuses],
    ["Container", pod.status.containerStatuses],
  ] as const) {
    for (const status of statuses ?? []) {
      const terminated = status.state?.terminated;
      if (
        !terminated ||
        (terminated.exitCode === 0 &&
          !terminated.signal &&
          (!terminated.reason || terminated.reason === "Completed"))
      )
        continue;

      const exit = [`exit code ${terminated.exitCode}`];
      if (terminated.signal) exit.push(`signal ${terminated.signal}`);
      // A memory kill names the limit it hit: the reader then knows the size
      // the run had and can start one at a larger tier.
      const memoryLimit =
        terminated.reason === "OOMKilled"
          ? containerMemoryLimit(pod, status.name)
          : null;
      if (memoryLimit) exit.push(`memory limit ${memoryLimit}`);
      if (kind === "Container" && terminated.reason === "OOMKilled") {
        explanations.push(
          describeContainerMemoryKill({
            pod,
            container: diagnosticText(status.name),
            exitCode: terminated.exitCode,
            finishedAt: terminated.finishedAt,
          }),
        );
      }
      details.push(
        `${kind} ${diagnosticText(status.name)}: ${diagnosticText(terminated.reason) || "Terminated"} (${exit.join(", ")})`,
      );
      const terminationMessage = diagnosticText(terminated.message);
      if (terminationMessage) details.push(terminationMessage);
      // The runtime writes why its volume stopped the run to the termination
      // message; this says the same when that write did not happen.
      else if (kind === "Container") {
        const workspace = workspaceExitExplanation(terminated.exitCode);
        if (workspace) details.push(workspace);
      }
    }
  }

  for (const condition of pod.status.conditions ?? []) {
    if (condition.type !== "DisruptionTarget" || condition.status !== "True")
      continue;
    const disruption = [
      diagnosticText(condition.reason),
      diagnosticText(condition.message),
    ]
      .filter(Boolean)
      .join(": ");
    if (disruption) details.push(disruption);
  }
  if (sandboxCondition && sandboxCondition.reason !== "PodFailed") {
    const context = [
      diagnosticText(sandboxCondition.reason),
      diagnosticText(sandboxCondition.message),
    ]
      .filter(Boolean)
      .join(": ");
    if (context) details.push(`Sandbox: ${context}`);
  }
  if (details.length === 0) {
    details.push("Kubernetes reported no additional failure details.");
  }
  const name = diagnosticText(pod.metadata?.name);
  const summary = [
    ...explanations,
    "The Agent Runtime pod failed.",
    ...(name ? [`Pod: ${diagnosticText(namespace)}/${name}`] : []),
    ...details,
  ].join("\n");
  return summary.length > 4096
    ? `${summary.slice(0, 4096 - TRUNCATED.length - 1)}\n${TRUNCATED}`
    : summary;
}

/** Failure code for a pod that `describeAgentRuntimePodFailure` reports. */
export function classifyAgentRuntimePodFailure(
  pod: V1Pod,
): Extract<AgentRunFailureCode, `pod.${string}`> {
  const disrupted = (pod.status?.conditions ?? []).some(
    (condition) =>
      condition.type === "DisruptionTarget" && condition.status === "True",
  );
  if (pod.status?.reason === "Evicted" || disrupted) return "pod.evicted";
  const containers = pod.status?.containerStatuses ?? [];
  const statuses = [
    ...(pod.status?.initContainerStatuses ?? []),
    ...containers,
  ];
  if (
    statuses.some((status) => status.state?.terminated?.reason === "OOMKilled")
  )
    return "pod.oom_killed";
  // The runtime's startup trap sets this status when the volume was full.
  if (
    containers.some(
      (status) =>
        status.state?.terminated?.exitCode ===
        AGENT_RUNTIME_WORKSPACE_FULL_EXIT_CODE,
    )
  )
    return "pod.workspace_full";
  return "pod.failed";
}

/** The Agent Sandbox `Finished` reason for a pod that exited with status 0. */
export const AGENT_SANDBOX_POD_SUCCEEDED_REASON = "PodSucceeded";

/**
 * Why a turn ended when its pod finished cleanly before the turn published a
 * result. The runtime's supervisor does not exit on its own while a turn runs,
 * so a clean exit means something outside the run stopped the pod. Usually
 * its node shut down (a Spot VM preemption, a node upgrade) and the kubelet
 * stopped the pod gracefully. Kubernetes then calls the pod Succeeded and the
 * Sandbox says "Pod completed successfully", which says the opposite of what
 * happened. The pod is often gone by the time the turn is read: without it,
 * the turn is `turn.interrupted`; with a disruption on record it is
 * `pod.evicted`. Both are retriable and auto-continue picks them up.
 */
export function describeAgentRuntimePodStop(
  pod: V1Pod | null,
  namespace: string,
): {
  reason: string;
  code: Extract<AgentRunFailureCode, "pod.evicted" | "turn.interrupted">;
} {
  const details: string[] = [];
  const reason = diagnosticText(pod?.status?.reason);
  const message = diagnosticText(pod?.status?.message);
  if (reason) details.push(`Reason: ${reason}`);
  if (message) details.push(message);
  let disrupted = false;
  for (const condition of pod?.status?.conditions ?? []) {
    if (condition.type !== "DisruptionTarget" || condition.status !== "True")
      continue;
    disrupted = true;
    const disruption = [
      diagnosticText(condition.reason),
      diagnosticText(condition.message),
    ]
      .filter(Boolean)
      .join(": ");
    if (disruption) details.push(disruption);
  }
  const name = diagnosticText(pod?.metadata?.name);
  const summary = [
    "The run's pod stopped before the turn finished. Kubernetes reported it as completed, but the turn saved no result, so something outside the run stopped it. This usually means its node shut down or was reclaimed, for example a Spot VM preemption.",
    "The run's files and conversation are kept. Continue the run to pick up where it stopped.",
    ...(name ? [`Pod: ${diagnosticText(namespace)}/${name}`] : []),
    ...details,
  ].join("\n");
  return {
    reason:
      summary.length > 4096
        ? `${summary.slice(0, 4096 - TRUNCATED.length - 1)}\n${TRUNCATED}`
        : summary,
    code:
      disrupted || reason === "Evicted" || reason === "Terminated"
        ? "pod.evicted"
        : "turn.interrupted",
  };
}

/**
 * The runtime tier a pod runs at, from its container's environment: a cold
 * pod gets it with the run's variables, a warm pool's pod with its template.
 * Null for a pod that does not say.
 */
export function agentRuntimePodTier(pod: V1Pod | null): string | null {
  for (const container of pod?.spec?.containers ?? []) {
    const tier = container.env?.find(
      (variable) => variable.name === AGENT_RUNTIME_TIER_ENV,
    )?.value;
    if (tier) return diagnosticText(tier) || null;
  }
  return null;
}

/**
 * A container the kernel killed for memory as a whole. On cgroup v2 the
 * kubelet sets `memory.oom.group`, so the kernel kills every process in the
 * container, PID 1 included, and the container exits: what it was running at
 * the time is gone with it. The limit is named as "memory limit of 8 GiB":
 * clients read the size the run had from it.
 */
function describeContainerMemoryKill(params: {
  pod: V1Pod;
  container: string;
  exitCode: number;
  finishedAt: Date | undefined;
}): string {
  const quantity = containerMemoryLimit(params.pod, params.container);
  const bytes = parseMemoryQuantity(quantity ?? undefined);
  const tier = agentRuntimePodTier(params.pod);
  const at =
    params.finishedAt && !Number.isNaN(new Date(params.finishedAt).getTime())
      ? ` at ${new Date(params.finishedAt)
          .toISOString()
          .replace("T", " ")
          .replace(/\.\d+Z$/, " UTC")}`
      : "";
  // A decimal quantity ("8G") is named as set, after its GiB.
  const asSet = quantity && /\d[kMGT]$/.test(quantity) ? ` (${quantity})` : "";
  const size =
    bytes !== null
      ? `It has a memory limit of ${formatLimitGibibytes(bytes)}${asSet}${tier ? ` at tier ${tier}` : ""}.`
      : quantity
        ? `It has a memory limit of ${quantity}${tier ? ` at tier ${tier}` : ""}.`
        : tier
          ? `It runs at tier ${tier}.`
          : "";
  return [
    `The run ran out of memory. The kernel killed every process in the ${params.container} container (OOMKilled, exit code ${params.exitCode})${at}.`,
    size,
    MEMORY_KILL_NEXT_STEP,
  ]
    .filter(Boolean)
    .join(" ");
}

function containerMemoryLimit(
  pod: V1Pod,
  containerName: string | undefined,
): string | null {
  const container = [
    ...(pod.spec?.initContainers ?? []),
    ...(pod.spec?.containers ?? []),
  ].find((candidate) => candidate.name === containerName);
  return diagnosticText(container?.resources?.limits?.memory) || null;
}

function diagnosticText(value: string | undefined): string {
  const text = stripVTControlCharacters(value ?? "")
    // oxlint-disable-next-line no-control-regex -- Kubernetes termination text must not inject terminal control characters
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
    .trim();
  return text.length > 1600
    ? `${text.slice(0, 1600 - TRUNCATED.length)}${TRUNCATED}`
    : text;
}
