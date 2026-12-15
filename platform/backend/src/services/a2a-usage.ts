import A2AUsageModel, {
  type A2AUsageLlmRow,
  type A2AUsageMessageRow,
  type A2AUsageTaskRow,
  type A2AUsageToolRow,
} from "@/models/a2a/usage";
import { isTerminalA2ATaskState } from "@/types/a2a-task";
import type {
  A2AContextUsage,
  A2ARunUsage,
  A2AUsageTotals,
} from "@/types/a2a-usage";

/**
 * Usage of A2A runs, read back from the persisted logs.
 *
 * ## What a run is
 *
 * Every message a client sends has a `messageId`; that id is the send's
 * invocation id and the id of its stored message row. A send is executed
 * either under a task or, for a plain blocking send to an in-process agent,
 * without one. A **run** is the unit usage is reported for:
 *
 * - a task, with every send addressed to it (the one that created it, and any
 *   that resumed it from `INPUT_REQUIRED`). Its run id is the task id, and its
 *   totals are cumulative over those sends;
 * - a send that never got a task. Its run id is its `messageId`.
 *
 * ## How records are attributed
 *
 * Model calls and tool executions carry the run they belong to in `run_id`:
 * the task id while a task exists, otherwise the send's `messageId`. A send
 * that only got its task afterwards (it paused for approval) therefore has
 * records under both, so a task's run reads its own id plus the ids of its
 * user messages. Each record carries exactly one `run_id` and each id belongs
 * to exactly one run, which is what keeps a conversation total free of double
 * counting. A subagent the run delegates to in-process inherits the run's id,
 * so its work is inside the run's totals, once.
 */

/** Most runs one conversation read lists; older ones are left out and flagged. */
const A2A_CONTEXT_USAGE_MAX_RUNS = 200;

const USER_ROLE = "ROLE_USER";
const AGENT_ROLE = "ROLE_AGENT";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A run located by id, before the caller's access to it is checked. */
type A2AUsageRunRef =
  | { kind: "task"; task: A2AUsageTaskRow }
  | { kind: "message"; message: A2AUsageMessageRow };

/**
 * Find the run an id names: a task id, or the `messageId` of a send. A send
 * that belongs to a task resolves to that task's run, so both ids read the
 * same totals.
 */
export async function findA2AUsageRun(
  runId: string,
): Promise<A2AUsageRunRef | null> {
  const task = await A2AUsageModel.findTask(runId);
  if (task) return { kind: "task", task };

  const message = await A2AUsageModel.findMessage(runId);
  if (!message || message.role !== USER_ROLE) return null;
  if (!message.taskId) return { kind: "message", message };

  const owningTask = await A2AUsageModel.findTask(message.taskId);
  return owningTask ? { kind: "task", task: owningTask } : null;
}

/** Usage of one run. The caller has already been authorized for it. */
export async function getA2ARunUsage(params: {
  run: A2AUsageRunRef;
  organizationId: string;
}): Promise<A2ARunUsage> {
  const asOf = new Date();
  const run =
    params.run.kind === "task"
      ? taskRun(
          params.run.task,
          await A2AUsageModel.findTaskMessages([params.run.task.id]),
        )
      : messageRun(
          params.run.message,
          await A2AUsageModel.findFirstTasklessReplyAfter({
            contextId: params.run.message.contextId,
            role: AGENT_ROLE,
            after: params.run.message.createdAt,
          }),
        );
  const [usage] = await readUsage({
    runs: [run],
    organizationId: params.organizationId,
  });
  return toRunUsage(run, usage, asOf);
}

/** Usage of a conversation and of each of its runs. Already authorized. */
export async function getA2AContextUsage(params: {
  contextId: string;
  organizationId: string;
}): Promise<A2AContextUsage> {
  const asOf = new Date();
  const limit = A2A_CONTEXT_USAGE_MAX_RUNS + 1;
  const [tasks, tasklessMessages] = await Promise.all([
    A2AUsageModel.findContextTasks({ contextId: params.contextId, limit }),
    // Each task-less run is a user message, usually followed by one reply.
    A2AUsageModel.findContextTasklessMessages({
      contextId: params.contextId,
      limit: limit * 2,
    }),
  ]);
  const taskMessages = await A2AUsageModel.findTaskMessages(
    tasks.map((task) => task.id),
  );

  const replies = tasklessMessages
    .filter((message) => message.role === AGENT_ROLE)
    .map((message) => message.createdAt)
    .sort((a, b) => a.getTime() - b.getTime());
  const allRuns = [
    ...tasks.map((task) =>
      taskRun(
        task,
        taskMessages.filter((message) => message.taskId === task.id),
      ),
    ),
    ...tasklessMessages
      .filter((message) => message.role === USER_ROLE)
      .map((message) =>
        messageRun(
          message,
          replies.find((reply) => reply >= message.createdAt) ?? null,
        ),
      ),
  ].sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());

  const runs = allRuns.slice(0, A2A_CONTEXT_USAGE_MAX_RUNS);
  const usages = await readUsage({
    runs,
    organizationId: params.organizationId,
  });
  const runUsages = runs.map((run, index) =>
    toRunUsage(run, usages[index], asOf),
  );

  return {
    contextId: params.contextId,
    asOf: asOf.toISOString(),
    coverage: runUsages.every((run) => run.coverage === "settled")
      ? "settled"
      : "partial",
    runCount: runUsages.length,
    runsTruncated:
      allRuns.length > A2A_CONTEXT_USAGE_MAX_RUNS ||
      tasks.length === limit ||
      tasklessMessages.length === limit * 2,
    usage: sumTotals(runUsages.map((run) => run.usage)),
    runs: runUsages,
  };
}

// === Internal helpers ===

interface Run {
  runId: string;
  kind: "task" | "message";
  task: A2AUsageTaskRow | null;
  contextId: string;
  /** Every `run_id` this run's records may carry. */
  recordIds: string[];
  invocationIds: string[];
  startedAt: Date;
  endedAt: Date | null;
}

function taskRun(task: A2AUsageTaskRow, messages: A2AUsageMessageRow[]): Run {
  const invocationIds = messages
    .filter((message) => message.role === USER_ROLE)
    .map((message) => message.id);
  return {
    runId: task.id,
    kind: "task",
    task,
    contextId: task.contextId,
    recordIds: [task.id, ...invocationIds],
    invocationIds,
    startedAt: task.createdAt,
    endedAt: isTerminalA2ATaskState(task.state)
      ? (task.stateChangedAt ?? task.createdAt)
      : null,
  };
}

/**
 * A send that ran without a task leaves no state of its own, so it counts as
 * settled once the conversation holds an agent reply written after it.
 */
function messageRun(message: A2AUsageMessageRow, repliedAt: Date | null): Run {
  return {
    runId: message.id,
    kind: "message",
    task: null,
    contextId: message.contextId,
    recordIds: [message.id],
    invocationIds: [message.id],
    startedAt: message.createdAt,
    endedAt: repliedAt,
  };
}

function toRunUsage(run: Run, usage: A2AUsageTotals, asOf: Date): A2ARunUsage {
  return {
    runId: run.runId,
    kind: run.kind,
    taskId: run.task?.id ?? null,
    contextId: run.contextId,
    agentId: run.task?.agentId ?? null,
    invocationIds: run.invocationIds,
    state: run.task?.state ?? null,
    startedAt: run.startedAt.toISOString(),
    endedAt: run.endedAt?.toISOString() ?? null,
    asOf: asOf.toISOString(),
    coverage: run.endedAt ? "settled" : "partial",
    usage,
  };
}

/** Totals of each run, in the order given, from two queries for all of them. */
async function readUsage(params: {
  runs: Run[];
  organizationId: string;
}): Promise<A2AUsageTotals[]> {
  const runByRecordId = new Map<string, number>();
  params.runs.forEach((run, index) => {
    for (const recordId of run.recordIds) runByRecordId.set(recordId, index);
  });
  const runIds = [...runByRecordId.keys()];
  const [llmRows, toolRows] = await Promise.all([
    A2AUsageModel.aggregateLlmCalls({
      runIds,
      organizationId: params.organizationId,
    }),
    A2AUsageModel.aggregateToolCalls({
      runIds,
      organizationId: params.organizationId,
    }),
  ]);

  const llmByRun = params.runs.map((): A2AUsageLlmRow[] => []);
  for (const row of llmRows) {
    const index = runByRecordId.get(row.runId);
    if (index !== undefined) llmByRun[index].push(row);
  }
  const toolsByRun = params.runs.map((): A2AUsageToolRow[] => []);
  for (const row of toolRows) {
    const index = runByRecordId.get(row.runId);
    if (index !== undefined) toolsByRun[index].push(row);
  }
  return params.runs.map((_, index) =>
    buildTotals(llmByRun[index], toolsByRun[index]),
  );
}

function buildTotals(
  llmRows: A2AUsageLlmRow[],
  toolRows: A2AUsageToolRow[],
): A2AUsageTotals {
  const totals = emptyTotals();
  const agents = new Map<string, A2AUsageTotals["agents"][number]>();

  for (const row of llmRows) {
    const delegation = parseDelegationPath(row.delegationPath);
    const tokens = rowTokens(row);
    totals.modelCalls.total += row.calls;
    totals.modelCalls.failed += row.failed;
    totals.modelCalls.failedOver += row.failedOver;
    totals.modelCalls.usageUnavailable += row.usageUnavailable;
    totals.modelCalls.inputEstimated += row.inputEstimatedCalls;
    totals.modelCalls[delegation.invocation] += row.calls;
    addTokens(totals.tokens, tokens);
    totals.toolCalls.blocked += row.blockedToolCalls;

    const key = `${row.agentId ?? ""}|${delegation.path.join(":")}`;
    const agent = agents.get(key);
    if (agent) {
      agent.modelCalls += row.calls;
      addTokens(agent.tokens, tokens);
    } else {
      agents.set(key, {
        agentId: row.agentId,
        invocation: delegation.invocation,
        parentAgentId: delegation.parentAgentId,
        delegationPath: delegation.path,
        modelCalls: row.calls,
        tokens,
      });
    }
    widen(totals, row.firstAt, row.lastAt);
  }

  const tools = new Map<string, A2AUsageTotals["tools"][number]>();
  for (const row of toolRows) {
    const outcome =
      row.isError === null ? "unknown" : row.isError ? "failed" : "succeeded";
    totals.toolCalls[outcome] += row.calls;
    const key = `${row.serverName}|${row.toolName ?? ""}`;
    const tool = tools.get(key) ?? {
      toolName: row.toolName,
      serverName: row.serverName,
      succeeded: 0,
      failed: 0,
      unknown: 0,
    };
    tool[outcome] += row.calls;
    tools.set(key, tool);
    widen(totals, row.firstAt, row.lastAt);
  }

  totals.toolCalls.total =
    totals.toolCalls.succeeded +
    totals.toolCalls.failed +
    totals.toolCalls.blocked +
    totals.toolCalls.unknown;
  totals.agents = sortAgents([...agents.values()]);
  totals.tools = sortTools([...tools.values()]);
  return totals;
}

/** Sum run totals into a conversation total; every record is in one run. */
function sumTotals(all: A2AUsageTotals[]): A2AUsageTotals {
  const totals = emptyTotals();
  const agents = new Map<string, A2AUsageTotals["agents"][number]>();
  const tools = new Map<string, A2AUsageTotals["tools"][number]>();

  for (const usage of all) {
    for (const key of MODEL_CALL_KEYS) {
      totals.modelCalls[key] += usage.modelCalls[key];
    }
    for (const key of TOOL_CALL_KEYS) {
      totals.toolCalls[key] += usage.toolCalls[key];
    }
    addTokens(totals.tokens, usage.tokens);
    for (const agent of usage.agents) {
      const key = `${agent.agentId ?? ""}|${agent.delegationPath.join(":")}`;
      const existing = agents.get(key);
      if (existing) {
        existing.modelCalls += agent.modelCalls;
        addTokens(existing.tokens, agent.tokens);
      } else {
        agents.set(key, { ...agent, tokens: { ...agent.tokens } });
      }
    }
    for (const tool of usage.tools) {
      const key = `${tool.serverName}|${tool.toolName ?? ""}`;
      const existing = tools.get(key);
      if (existing) {
        existing.succeeded += tool.succeeded;
        existing.failed += tool.failed;
        existing.unknown += tool.unknown;
      } else {
        tools.set(key, { ...tool });
      }
    }
    widen(
      totals,
      usage.firstRecordAt ? new Date(usage.firstRecordAt) : null,
      usage.lastRecordAt ? new Date(usage.lastRecordAt) : null,
    );
  }

  totals.agents = sortAgents([...agents.values()]);
  totals.tools = sortTools([...tools.values()]);
  return totals;
}

const MODEL_CALL_KEYS = [
  "total",
  "failed",
  "failedOver",
  "usageUnavailable",
  "inputEstimated",
  "direct",
  "delegated",
] as const;
const TOOL_CALL_KEYS = [
  "total",
  "succeeded",
  "failed",
  "blocked",
  "unknown",
] as const;

function emptyTokens(): A2AUsageTotals["tokens"] {
  return {
    input: 0,
    inputEstimated: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    output: 0,
    // Reasoning tokens are a subset of output that no persisted record keeps.
    reasoning: null,
    total: 0,
  };
}

function emptyTotals(): A2AUsageTotals {
  return {
    modelCalls: {
      total: 0,
      failed: 0,
      failedOver: 0,
      usageUnavailable: 0,
      inputEstimated: 0,
      direct: 0,
      delegated: 0,
    },
    tokens: emptyTokens(),
    toolCalls: { total: 0, succeeded: 0, failed: 0, blocked: 0, unknown: 0 },
    tools: [],
    agents: [],
    firstRecordAt: null,
    lastRecordAt: null,
  };
}

/**
 * The stored input count is uncached input only, and the one-hour cache
 * writes are part of the cache writes, so the total adds each token once.
 */
function rowTokens(row: A2AUsageLlmRow): A2AUsageTotals["tokens"] {
  return {
    ...emptyTokens(),
    input: row.inputTokens,
    inputEstimated: row.inputEstimatedTokens,
    cacheRead: row.cacheReadTokens,
    cacheWrite: row.cacheWriteTokens,
    cacheWrite1h: row.cacheWrite1hTokens,
    output: row.outputTokens,
    total:
      row.inputTokens +
      row.cacheReadTokens +
      row.cacheWriteTokens +
      row.outputTokens,
  };
}

function addTokens(
  target: A2AUsageTotals["tokens"],
  added: A2AUsageTotals["tokens"],
): void {
  target.input += added.input;
  target.inputEstimated += added.inputEstimated;
  target.cacheRead += added.cacheRead;
  target.cacheWrite += added.cacheWrite;
  target.cacheWrite1h += added.cacheWrite1h;
  target.output += added.output;
  target.total += added.total;
}

function widen(
  totals: A2AUsageTotals,
  first: Date | null,
  last: Date | null,
): void {
  if (
    first &&
    (!totals.firstRecordAt || first < new Date(totals.firstRecordAt))
  ) {
    totals.firstRecordAt = first.toISOString();
  }
  if (last && (!totals.lastRecordAt || last > new Date(totals.lastRecordAt))) {
    totals.lastRecordAt = last.toISOString();
  }
}

/**
 * A delegated call records the ids of the agents on its path, root first and
 * `:`-joined. Anything else in that field is a client's own label for itself
 * and means a direct call.
 */
function parseDelegationPath(value: string | null): {
  invocation: "direct" | "delegated";
  parentAgentId: string | null;
  path: string[];
} {
  const path = value?.split(":") ?? [];
  if (path.length === 0 || !path.every((id) => UUID_PATTERN.test(id))) {
    return { invocation: "direct", parentAgentId: null, path: [] };
  }
  return path.length > 1
    ? { invocation: "delegated", parentAgentId: path[path.length - 2], path }
    : { invocation: "direct", parentAgentId: null, path };
}

function sortAgents(
  agents: A2AUsageTotals["agents"],
): A2AUsageTotals["agents"] {
  return agents.sort(
    (a, b) =>
      a.delegationPath.length - b.delegationPath.length ||
      a.delegationPath.join(":").localeCompare(b.delegationPath.join(":")) ||
      (a.agentId ?? "").localeCompare(b.agentId ?? ""),
  );
}

function sortTools(tools: A2AUsageTotals["tools"]): A2AUsageTotals["tools"] {
  return tools.sort(
    (a, b) =>
      a.serverName.localeCompare(b.serverName) ||
      (a.toolName ?? "").localeCompare(b.toolName ?? ""),
  );
}
