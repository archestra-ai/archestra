import { z } from "zod";
import { A2ATaskModel, AgentRunModel } from "@/models";
import type { A2ATaskLineage } from "@/models/a2a/task";
import type { A2AActor, A2AOAuthExecution } from "@/types/a2a-actor";
import { isTerminalA2ATaskState } from "@/types/a2a-task";
import type { AgentRunCompletionTarget } from "@/types/agent-runtime";

/**
 * The A2A task a delegating call is part of, when there is one the caller
 * owns.
 *
 * A tool call carries a run ID. For an in-process A2A task it is the task's
 * own ID, set by the platform. Through the MCP gateway it is a header the
 * client sent, and other surfaces put IDs of other kinds there. So the ID is
 * only a claim: it names a delegating task when that task exists, is still
 * running, belongs to the same actor, and was created for the agent that is
 * delegating. Anything
 * else is no link, never an error: a run without a parent is an ordinary run.
 */
export async function resolveDelegatingTask(params: {
  runId: string | undefined;
  actor: A2AActor;
  delegatingAgentId: string;
}): Promise<DelegatingTask | null> {
  const taskId = z.string().uuid().safeParse(params.runId);
  if (!taskId.success) return null;
  const task = await A2ATaskModel.findOwnedByActor({
    taskId: taskId.data,
    actorKind: params.actor.kind,
    actorId: params.actor.id,
  });
  if (!task || task.agentId !== params.delegatingAgentId) return null;
  // A turn delegates while it runs. A finished task named by a later call is
  // a stale or borrowed ID, and must not gain children or follow-ups.
  if (isTerminalA2ATaskState(task.state)) return null;
  return {
    taskId: task.id,
    contextId: task.contextId,
    agentId: params.delegatingAgentId,
    deliversDelegatedResults:
      task.deliversDelegatedResults &&
      // A task that is itself a turn of an Agent Runtime run has a workspace
      // only one turn may hold. Its agent reads the child with its run tools.
      !(await AgentRunModel.findByTaskId(task.id)),
  };
}

/** The lineage of a run a task delegates. */
export function delegatedRunLineage(
  delegating: DelegatingTask | null,
): A2ATaskLineage | undefined {
  return delegating ? { parentTaskId: delegating.taskId } : undefined;
}

/**
 * Where a delegated run reports when no chat thread or email does: back into
 * the delegating task's context, when a caller is reading it. A run started
 * for an OAuth application names it, so the follow-up runs for it too.
 */
export function delegatedRunA2ACompletionTarget(
  delegating: DelegatingTask | null,
  oauthExecution?: A2AOAuthExecution,
): Extract<AgentRunCompletionTarget, { type: "a2a" }> | undefined {
  if (!delegating?.deliversDelegatedResults) return undefined;
  if (oauthExecution && !oauthExecution.serviceAccountId) {
    throw new Error(
      "A run delegated for an OAuth application needs the service account it acts as.",
    );
  }
  return {
    type: "a2a",
    parentTaskId: delegating.taskId,
    parentContextId: delegating.contextId,
    parentAgentId: delegating.agentId,
    ...(oauthExecution?.serviceAccountId
      ? {
          oauthExecution: {
            tokenId: oauthExecution.tokenId,
            clientId: oauthExecution.clientId,
            serviceAccountId: oauthExecution.serviceAccountId,
          },
        }
      : {}),
  };
}

interface DelegatingTask {
  taskId: string;
  contextId: string;
  agentId: string;
  /** A finished run starts a follow-up task in the delegating task's context. */
  deliversDelegatedResults: boolean;
}
