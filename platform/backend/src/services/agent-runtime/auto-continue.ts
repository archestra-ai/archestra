import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import config from "@/config";
import logger from "@/logging";
import { AgentRunModel, AgentWorkspaceModel } from "@/models";
import { ResourcePermissions } from "@/services/resource-permissions";
import type { A2AActor } from "@/types/a2a-actor";
import { classifyAgentRunFailure } from "./run-failure";

/**
 * Agent Runtime resiliency: continue a turn whose pod was lost.
 *
 * A run's state survives its pod. The workspace volume holds the checkout,
 * `HOME` (and with it the coding agent's own conversation) and the turn
 * files, and the Sandbox recreates a lost pod on that volume. What does not
 * survive is the turn in flight: the runtime finds it half done on the new
 * pod and ends it as `runtime.interrupted` (`turn.interrupted` here) rather
 * than replaying commands that may already have run; Kubernetes evicting or
 * preempting the pod ends it as `pod.evicted`. Either way the run is left
 * failed with a workspace that can take a new turn, and until now it waited
 * for someone to continue it.
 *
 * With `ARCHESTRA_AGENT_RUNTIME_AUTO_CONTINUE_INTERRUPTED_TURNS=true`, such a
 * failure starts that new turn itself, exactly as a person continuing the run
 * would: same actor, Agent, workspace and conversation, with a message that
 * says what happened. At most {@link MAX_INTERRUPTED_TURNS} lost turns per
 * workspace within {@link INTERRUPTION_WINDOW_MS} are continued, so a pod that
 * keeps dying ends failed instead of looping.
 */

/** Failures that mean the pod went away under a turn, not that the turn failed. */
const INTERRUPTION_FAILURE_CODES = ["turn.interrupted", "pod.evicted"] as const;

/** @internal exported for tests */
export const MAX_INTERRUPTED_TURNS = 3;
/** @internal exported for tests */
export const INTERRUPTION_WINDOW_MS = 60 * 60 * 1000;
/** A turn that would start this close to the workspace's deadline is not worth it. */
const MIN_REMAINING_RETENTION_MS = 10 * 60 * 1000;

/**
 * What the continued turn is told. The deployment's app name is read at call
 * time so white-labeled deployments name themselves.
 * @internal exported for tests
 */
export const autoContinueMessage = () =>
  [
    `${archestraMcpBranding.appName}: your previous turn was interrupted because the machine running this session went away (for example, a cloud node was reclaimed). Neither you nor the user stopped it.`,
    "Your files and this conversation are intact, but the command or tool call that was running when it stopped may or may not have finished.",
    "Check the current state of your work (files, git status, anything you were starting or creating), then continue the original task from where it stopped. Do not repeat side effects that already happened.",
  ].join("\n\n");

/** Whether a failure is a lost pod that the platform continues by itself. */
export function continuesAfterInterruption(failure: unknown): boolean {
  if (!config.agentRuntime.autoContinueInterruptedTurns) return false;
  const { code } = classifyAgentRunFailure(failure);
  return (INTERRUPTION_FAILURE_CODES as readonly string[]).includes(code);
}

/**
 * Start a follow-up turn for a turn whose pod was lost. Returns the new
 * task's ID, or null when the turn is not continued. Never throws: the
 * failed turn is already settled, and a continuation that cannot start
 * leaves it exactly as it was.
 */
export async function continueInterruptedTurn(params: {
  taskId: string;
  failure: unknown;
  abortSignal?: AbortSignal;
}): Promise<string | null> {
  try {
    if (params.abortSignal?.aborted) return null;
    if (!continuesAfterInterruption(params.failure)) return null;

    const run = await AgentRunModel.findByTaskId(params.taskId);
    if (!run) return null;
    const workspace = await AgentWorkspaceModel.findByWorkloadName(
      run.workloadName,
    );
    if (
      !workspace ||
      workspace.activeTaskId ||
      !["idle", "suspended"].includes(workspace.state) ||
      workspace.expiresAt.getTime() - Date.now() < MIN_REMAINING_RETENTION_MS
    ) {
      logger.info(
        { taskId: params.taskId, workspaceState: workspace?.state },
        "Agent Runtime turn was interrupted; its workspace cannot take a new turn, so it is not continued",
      );
      return null;
    }

    const interrupted = await AgentRunModel.countFailedTurns({
      workloadName: run.workloadName,
      codes: INTERRUPTION_FAILURE_CODES,
      since: new Date(Date.now() - INTERRUPTION_WINDOW_MS),
    });
    if (interrupted > MAX_INTERRUPTED_TURNS) {
      logger.warn(
        { taskId: params.taskId, interrupted },
        "Agent Runtime turns in this workspace keep being interrupted; not continuing again",
      );
      return null;
    }

    const actor: A2AActor = {
      kind: run.actorKind as A2AActor["kind"],
      id: run.actorId,
      organizationId: run.organizationId,
    };
    // As when a person continues the run: a new turn uses the Agent.
    if (
      (actor.kind === "user" || actor.kind === "serviceAccount") &&
      !(await ResourcePermissions.allows({
        userId:
          actor.kind === "serviceAccount"
            ? serviceAccountUserId(actor.id)
            : actor.id,
        organizationId: actor.organizationId,
        resource: "agent",
        scope: run.agentId,
        action: "use",
      }))
    ) {
      return null;
    }

    // Loaded here: the task entry point reaches the A2A manager, which runs
    // this module's callers.
    const { startDetachedAgentTask } = await import("./start-task");
    const continuation = await startDetachedAgentTask({
      actor,
      agentId: run.agentId,
      message: autoContinueMessage(),
      systemParams: {
        resumeFromTaskId: run.taskId,
        completionTarget: run.completionTarget ?? undefined,
        projectId: run.projectId ?? undefined,
      },
    });
    logger.info(
      {
        taskId: params.taskId,
        continuationTaskId: continuation.id,
        interrupted,
      },
      "Continued an interrupted Agent Runtime turn in its workspace",
    );
    return continuation.id;
  } catch (error) {
    logger.warn(
      { error, taskId: params.taskId },
      "Could not continue an interrupted Agent Runtime turn",
    );
    return null;
  }
}
