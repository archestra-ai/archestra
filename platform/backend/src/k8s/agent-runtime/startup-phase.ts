import type { AgentRunAttachPhase } from "@archestra/shared";
import type * as k8s from "@kubernetes/client-node";
import { AGENT_RUNTIME_EGRESS_CONTAINER_NAME } from "./egress-sidecar";
import type { AgentSandbox } from "./manifests";

/** One reportable step of an attach, before the terminal is live. */
export type AgentRuntimeStartupProgress = {
  phase: AgentRunAttachPhase;
  message: string;
  detail: string | null;
};

/**
 * Describe what a run's pod is currently waiting on.
 *
 * Kubernetes already explains itself — an unschedulable pod names the
 * constraint it failed, a failing pull names the image — but none of that
 * reaches the person watching a terminal that says "Connecting…". This turns
 * the pod's own status into that sentence.
 *
 * `null` is the pre-pod case: the Job is accepted and nothing carries it yet.
 */
export function describeAgentRuntimeStartupProgress(
  pod: k8s.V1Pod | null,
): AgentRuntimeStartupProgress {
  if (!pod) {
    return {
      phase: "queued",
      message: "Waiting for the run to be scheduled",
      detail: null,
    };
  }

  const phase = pod.status?.phase;

  if (phase === "Pending") {
    const unschedulable = findUnschedulableCondition(pod);
    if (unschedulable) {
      return {
        phase: "scheduling",
        message: "Waiting for a node with room for this run",
        detail: unschedulable,
      };
    }

    const waiting = findContainerStartupProgress(pod);
    if (waiting) return waiting;

    // Scheduled, but no container has reported a state yet.
    return isScheduled(pod)
      ? {
          phase: "pulling",
          message: "Preparing the container",
          detail: null,
        }
      : {
          phase: "scheduling",
          message: "Waiting for a node",
          detail: null,
        };
  }

  if (phase === "Running") {
    // A Running pod can still hold a container that is not up: a crash loop
    // reports here, and silently calling that "starting" is how a broken image
    // spends the whole attach timeout looking like a slow one.
    const waiting = findContainerStartupProgress(pod);
    if (waiting?.detail) {
      return { ...waiting, phase: "starting" };
    }
    return {
      phase: "starting",
      message: "Waiting for the agent session",
      detail: null,
    };
  }

  const containerProgress = findContainerStartupProgress(pod);
  if (containerProgress?.detail) return containerProgress;

  // Succeeded/Failed/Unknown: the callers that wait for a terminal treat these
  // as the end of the road, but a phase is still reported so a run that
  // finished mid-attach explains itself rather than timing out silently.
  return {
    phase: "starting",
    message: "Waiting for the agent session",
    detail: pod.status?.message ?? pod.status?.reason ?? null,
  };
}

/** The attach step after the agent session exists and before output flows. */
export function attachingProgress(): AgentRuntimeStartupProgress {
  return {
    phase: "attaching",
    message: "Opening the terminal stream",
    detail: null,
  };
}

/**
 * Whether two reports say the same thing.
 *
 * Startup is polled once a second; without this every subscriber would get a
 * message per tick saying nothing new.
 */
export function isSameAgentRuntimeStartupProgress(
  a: AgentRuntimeStartupProgress | null,
  b: AgentRuntimeStartupProgress,
): boolean {
  return (
    a !== null &&
    a.phase === b.phase &&
    a.message === b.message &&
    a.detail === b.detail
  );
}

export type AgentRuntimeStartupProgressReporter = (
  progress: AgentRuntimeStartupProgress & { resourceName?: string | null },
) => void;

/** Whether a container is stuck because its image cannot be pulled. */
export function hasAgentRuntimeImagePullFailure(
  pod: k8s.V1Pod | null | undefined,
): boolean {
  return [
    ...(pod?.status?.initContainerStatuses ?? []),
    ...(pod?.status?.containerStatuses ?? []),
  ].some((status) =>
    IMAGE_WAITING_REASONS.has(status.state?.waiting?.reason ?? ""),
  );
}

// ===================== internals =====================

/**
 * Waiting reasons that mean the image itself is the problem, not the wait.
 * These are surfaced verbatim: "ImagePullBackOff: manifest unknown" is the
 * whole diagnosis, and hiding it behind "Connecting…" costs an operator the
 * trip to `kubectl describe`.
 */
const IMAGE_WAITING_REASONS = new Set([
  "ErrImagePull",
  "ImagePullBackOff",
  "ImageInspectError",
  "InvalidImageName",
  "RegistryUnavailable",
]);

/** Waiting reasons that are ordinary progress, not a fault. */
const BENIGN_WAITING_REASONS = new Set([
  "ContainerCreating",
  "PodInitializing",
]);

function findContainerStartupProgress(
  pod: k8s.V1Pod,
): AgentRuntimeStartupProgress | null {
  // The runtime's PodInitializing state only says an init container has not
  // finished. Inspect the init container itself before that generic wait so
  // workspace setup (or its failure) is not presented as an image download.
  for (const status of pod.status?.initContainerStatuses ?? []) {
    // The egress sidecar keeps running beside the agent by design.
    if (
      status.name === AGENT_RUNTIME_EGRESS_CONTAINER_NAME &&
      status.state?.running &&
      status.started
    )
      continue;
    if (status.state?.running) {
      return {
        phase: "pulling",
        message: "Preparing the Agent",
        detail: null,
      };
    }
    const terminated = status.state?.terminated;
    if (terminated && terminated.exitCode !== 0) {
      return {
        phase: "pulling",
        message: "Agent initialization failed",
        detail: `${status.name} (exit code ${terminated.exitCode}): ${joinReason(terminated.reason, terminated.message) ?? "Init container exited"}`,
      };
    }
    const waiting = describeWaitingContainer(status);
    if (waiting) return waiting;
  }

  for (const status of pod.status?.containerStatuses ?? []) {
    const waiting = describeWaitingContainer(status);
    if (waiting) return waiting;
  }
  return null;
}

function describeWaitingContainer(
  status: k8s.V1ContainerStatus,
): AgentRuntimeStartupProgress | null {
  const waiting = status.state?.waiting;
  if (!waiting?.reason) return null;

  if (BENIGN_WAITING_REASONS.has(waiting.reason)) {
    return {
      phase: "pulling",
      message:
        waiting.reason === "PodInitializing"
          ? "Preparing the Agent"
          : "Preparing the agent container",
      detail: null,
    };
  }

  const detail = joinReason(waiting.reason, waiting.message);
  if (IMAGE_WAITING_REASONS.has(waiting.reason)) {
    return { phase: "pulling", message: "Pulling the agent image", detail };
  }
  // Anything else (CreateContainerConfigError, CrashLoopBackOff, a reason
  // this build has never heard of) is still worth showing rather than
  // flattening into a generic wait.
  return { phase: "pulling", message: "Starting the container", detail };
}

/**
 * The scheduler's own wording ("0/17 nodes are available: 11 Insufficient
 * memory, 5 node(s) didn't match Pod's node affinity/selector…") is written
 * for whoever runs the cluster. The person waiting on a run only needs to know
 * the cluster is full and that the wait is expected to end.
 */
function findUnschedulableCondition(pod: k8s.V1Pod): string | null {
  const scheduled = pod.status?.conditions?.find(
    (condition) => condition.type === "PodScheduled",
  );
  if (!scheduled || scheduled.status === "True") return null;
  const message = scheduled.message ?? "";
  const nodes = message.match(/\b\d+\/(\d+) nodes are available/)?.[1];
  const where = nodes ? `None of the ${nodes} nodes` : "No node";
  if (/insufficient (cpu|memory)/i.test(message)) {
    return `${where} has enough free CPU or memory right now. The run starts when other runs finish or the cluster adds a node.`;
  }
  return `${where} can take this run yet. The run starts when the cluster has room for it.`;
}

function isScheduled(pod: k8s.V1Pod): boolean {
  return (
    pod.status?.conditions?.some(
      (condition) =>
        condition.type === "PodScheduled" && condition.status === "True",
    ) ?? false
  );
}

function joinReason(
  reason: string | undefined,
  message: string | undefined,
): string | null {
  if (reason && message) return `${reason}: ${message}`;
  return reason ?? message ?? null;
}

/**
 * Whether a pod has yet to start any container: it still waits for a node,
 * a volume or its image. Nothing in it needs a graceful stop, while an
 * ordinary delete leaves a pod that is pulling its image Terminating until
 * the pull ends.
 */
export function podHasNotStarted(pod: k8s.V1Pod): boolean {
  if (pod.status?.phase !== "Pending") return false;
  return [
    ...(pod.status.initContainerStatuses ?? []),
    ...(pod.status.containerStatuses ?? []),
  ].every(
    ({ state, lastState }) =>
      !state?.running &&
      !state?.terminated &&
      !lastState?.running &&
      !lastState?.terminated,
  );
}

/**
 * Why a run's sandbox still has no pod, from the sandbox's own status, for
 * the error of a start or resume that timed out before any pod appeared. The
 * sandbox controller creates the pod, so its conditions are where the cause
 * is, and a sandbox it never wrote a status on points at the controller
 * itself. Null when the sandbox is gone, which the caller reports otherwise.
 */
export function describeSandboxWithoutPod(
  sandbox: Pick<AgentSandbox, "status"> | null,
): string | null {
  if (!sandbox) return null;
  const unmet = (sandbox.status?.conditions ?? [])
    .filter((condition) => condition.status !== "True")
    .map((condition) =>
      [condition.type, condition.reason, condition.message]
        .filter(Boolean)
        .join(": "),
    );
  if (unmet.length > 0) {
    return `No pod was created; the sandbox controller reports ${unmet.join("; ")}.`;
  }
  if (!sandbox.status?.conditions?.length) {
    return "No pod was created, and the sandbox controller has not reported on the run's sandbox. Check that the sandbox controller is running in the cluster.";
  }
  return null;
}
