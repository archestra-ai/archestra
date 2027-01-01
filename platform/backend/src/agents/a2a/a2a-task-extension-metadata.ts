import type { A2AActor } from "@/agents/a2a/a2a-base";
import {
  A2A_DELEGATED_RUNS_EXTENSION_URI,
  A2A_USAGE_EXTENSION_URI,
  type A2AActivatedExtensions,
} from "@/agents/a2a/a2a-extensions";
import type { A2AProtocolTask } from "@/agents/a2a/a2a-protocol";
import { A2ATaskLineageModel, A2ATaskModel } from "@/models";

/**
 * Add the active extensions' data to tasks about to be sent to a client, in
 * the `metadata` of each. One set of queries for all the tasks given.
 *
 * This runs where a response leaves the protocol route, not where a task is
 * serialized: only a request names extensions, and every other caller of the
 * task serializer gets the task as the specification defines it.
 */
export async function addA2AExtensionMetadata(params: {
  tasks: A2AProtocolTask[];
  actor: A2AActor;
  extensions: A2AActivatedExtensions;
}): Promise<void> {
  const { tasks, extensions } = params;
  if (tasks.length === 0) return;
  const taskIds = tasks.map((task) => task.id);
  const [delegatedRuns, usage] = await Promise.all([
    extensions.has(A2A_DELEGATED_RUNS_EXTENSION_URI)
      ? readDelegatedRuns({ taskIds, actor: params.actor })
      : null,
    extensions.has(A2A_USAGE_EXTENSION_URI) ? readA2ATaskUsage(taskIds) : null,
  ]);
  for (const task of tasks) {
    task.metadata = {
      ...task.metadata,
      ...(delegatedRuns
        ? { [A2A_DELEGATED_RUNS_EXTENSION_URI]: delegatedRuns.get(task.id) }
        : {}),
      ...(usage ? { [A2A_USAGE_EXTENSION_URI]: usage.get(task.id) } : {}),
    };
  }
}

/**
 * Add usage to a turn's reply when the reply is a message and no task: the
 * turn's own model and tool use, which is all of it, since only a task can
 * delegate a run.
 */
export async function addA2AMessageUsage(params: {
  message: { metadata?: Record<string, unknown> };
  /** The message ID the caller sent: what the turn is logged under. */
  requestMessageId: string;
  agent: { id: string; name: string };
  /** When the turn began. */
  since: Date;
  extensions: A2AActivatedExtensions;
}): Promise<void> {
  if (!params.extensions.has(A2A_USAGE_EXTENSION_URI)) return;
  const counters = await A2ATaskLineageModel.findMessageTurnUsage({
    messageId: params.requestMessageId,
    agentId: params.agent.id,
    since: params.since,
  });
  const usage: A2ATaskUsage = {
    ...counters,
    complete: true,
    byAgent: [
      {
        agentId: params.agent.id,
        agentName: params.agent.name,
        role: "root",
        ...counters,
      },
    ],
  };
  params.message.metadata = {
    ...params.message.metadata,
    [A2A_USAGE_EXTENSION_URI]: usage,
  };
}

/**
 * Usage of each task and the runs it delegated, read now. `complete` is false
 * while any of that work is still running: the totals then grow, and a later
 * read of the task returns the final ones.
 */
export async function readA2ATaskUsage(
  taskIds: string[],
): Promise<Map<string, A2ATaskUsage>> {
  const [rows, unfinished, tasks] = await Promise.all([
    A2ATaskLineageModel.findUsage(taskIds),
    A2ATaskLineageModel.findTasksWithUnfinishedWork(taskIds),
    A2ATaskModel.findByIds(taskIds),
  ]);
  const rootAgentByTask = new Map(tasks.map((task) => [task.id, task.agentId]));
  const byTask = new Map<string, A2ATaskUsage>(
    taskIds.map((taskId) => [
      taskId,
      { ...ZERO_USAGE, complete: !unfinished.has(taskId), byAgent: [] },
    ]),
  );
  for (const row of rows) {
    const usage = byTask.get(row.rootTaskId);
    if (!usage) continue;
    const counters = {
      llmRequests: row.llmRequests,
      inputTokens: row.inputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      outputTokens: row.outputTokens,
      costUsd: row.costUsd,
      toolCalls: row.toolCalls,
    };
    for (const key of COUNTER_KEYS) usage[key] += counters[key];
    usage.byAgent.push({
      agentId: row.agentId,
      agentName: row.agentName,
      role:
        row.agentId === rootAgentByTask.get(row.rootTaskId)
          ? "root"
          : "delegate",
      ...counters,
    });
  }
  return byTask;
}

// === Internal helpers ===

interface UsageCounters {
  llmRequests: number;
  /**
   * Prompt tokens charged at the full input rate. Cache reads and writes are
   * counted apart, so the three add up to the prompt the models read.
   */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  costUsd: number;
  toolCalls: number;
}

interface A2ATaskUsage extends UsageCounters {
  /** False while the task or a run it delegated is still working. */
  complete: boolean;
  byAgent: Array<
    UsageCounters & {
      agentId: string | null;
      agentName: string | null;
      /** `root` is the task's own agent; `delegate` did work it handed on. */
      role: "root" | "delegate";
    }
  >;
}

const COUNTER_KEYS = [
  "llmRequests",
  "inputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "outputTokens",
  "costUsd",
  "toolCalls",
] as const satisfies ReadonlyArray<keyof UsageCounters>;

const ZERO_USAGE: UsageCounters = {
  llmRequests: 0,
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  toolCalls: 0,
};

interface DelegatedRunsMetadata {
  /** Runs this task's agent delegated, oldest first. */
  runs: Array<{
    taskId: string;
    contextId: string;
    agentId: string | null;
    agentName: string | null;
    state: string;
    /** When the run last changed state. */
    timestamp: string | null;
    /** The task that delivered the run's result to this conversation. */
    followUpTaskId: string | null;
  }>;
  /** Set on a follow-up task: the run whose result it delivers. */
  followUpOf?: { taskId: string; delegatedByTaskId: string | null };
}

async function readDelegatedRuns(params: {
  taskIds: string[];
  actor: A2AActor;
}): Promise<Map<string, DelegatedRunsMetadata>> {
  const [runs, origins] = await Promise.all([
    A2ATaskLineageModel.findDelegatedRuns({
      parentTaskIds: params.taskIds,
      actorKind: params.actor.kind,
      actorId: params.actor.id,
    }),
    A2ATaskLineageModel.findFollowUpOrigins(params.taskIds),
  ]);
  const byTask = new Map<string, DelegatedRunsMetadata>(
    params.taskIds.map((taskId) => [taskId, { runs: [] }]),
  );
  for (const run of runs) {
    byTask.get(run.parentTaskId)?.runs.push({
      taskId: run.taskId,
      contextId: run.contextId,
      agentId: run.agentId,
      agentName: run.agentName,
      state: run.state,
      timestamp: run.stateChangedAt?.toISOString() ?? null,
      followUpTaskId: run.followUpTaskId,
    });
  }
  for (const origin of origins) {
    const metadata = byTask.get(origin.taskId);
    if (metadata) {
      metadata.followUpOf = {
        taskId: origin.childTaskId,
        delegatedByTaskId: origin.parentTaskId,
      };
    }
  }
  return byTask;
}
