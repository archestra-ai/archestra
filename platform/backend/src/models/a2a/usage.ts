import { and, asc, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import type { A2ATaskState } from "@/types/a2a-task";

/** A task as the usage read needs it: identity, state and times, no content. */
export interface A2AUsageTaskRow {
  id: string;
  contextId: string;
  agentId: string | null;
  state: A2ATaskState;
  createdAt: Date;
  stateChangedAt: Date | null;
}

/** A stored message without its parts or content. */
export interface A2AUsageMessageRow {
  id: string;
  contextId: string;
  taskId: string | null;
  role: string;
  createdAt: Date;
}

/** LLM calls of one run by one agent on one delegation path. */
export interface A2AUsageLlmRow {
  runId: string;
  agentId: string | null;
  /** `interactions.external_agent_id`: the delegation path, root first. */
  delegationPath: string | null;
  calls: number;
  failed: number;
  failedOver: number;
  usageUnavailable: number;
  inputEstimatedCalls: number;
  inputTokens: number;
  inputEstimatedTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  blockedToolCalls: number;
  firstAt: Date | null;
  lastAt: Date | null;
}

/** Executed tool calls of one run, by tool and outcome. */
export interface A2AUsageToolRow {
  runId: string;
  toolName: string | null;
  serverName: string;
  isError: boolean | null;
  calls: number;
  firstAt: Date | null;
  lastAt: Date | null;
}

const taskColumns = {
  id: schema.a2aTasksTable.id,
  contextId: schema.a2aTasksTable.contextId,
  agentId: schema.a2aTasksTable.agentId,
  state: schema.a2aTasksTable.state,
  createdAt: schema.a2aTasksTable.createdAt,
  stateChangedAt: schema.a2aTasksTable.stateChangedAt,
};

const messageColumns = {
  id: schema.a2aMessagesTable.id,
  contextId: schema.a2aMessagesTable.contextId,
  taskId: schema.a2aMessagesTable.taskId,
  role: schema.a2aMessagesTable.role,
  createdAt: schema.a2aMessagesTable.createdAt,
};

/**
 * Reads behind the A2A usage endpoints. Every total comes from the two
 * persisted logs (`interactions` for model calls, `mcp_tool_calls` for tool
 * executions) through their `run_id`, so it does not depend on tracing. Only
 * metadata columns are selected: no query here touches a prompt, a message
 * part, a tool argument or a tool result.
 */
class A2AUsageModel {
  static async findTask(id: string): Promise<A2AUsageTaskRow | null> {
    const [task] = await db
      .select(taskColumns)
      .from(schema.a2aTasksTable)
      .where(eq(schema.a2aTasksTable.id, id))
      .limit(1);
    return task ?? null;
  }

  static async findMessage(id: string): Promise<A2AUsageMessageRow | null> {
    const [message] = await db
      .select(messageColumns)
      .from(schema.a2aMessagesTable)
      .where(eq(schema.a2aMessagesTable.id, id))
      .limit(1);
    return message ?? null;
  }

  /** The newest `limit` tasks of a context, newest first. */
  static async findContextTasks(params: {
    contextId: string;
    limit: number;
  }): Promise<A2AUsageTaskRow[]> {
    return db
      .select(taskColumns)
      .from(schema.a2aTasksTable)
      .where(eq(schema.a2aTasksTable.contextId, params.contextId))
      .orderBy(
        desc(schema.a2aTasksTable.createdAt),
        desc(schema.a2aTasksTable.id),
      )
      .limit(params.limit);
  }

  /** The messages of these tasks, oldest first. */
  static async findTaskMessages(
    taskIds: readonly string[],
  ): Promise<A2AUsageMessageRow[]> {
    if (taskIds.length === 0) return [];
    return db
      .select(messageColumns)
      .from(schema.a2aMessagesTable)
      .where(inArray(schema.a2aMessagesTable.taskId, [...taskIds]))
      .orderBy(
        asc(schema.a2aMessagesTable.createdAt),
        asc(schema.a2aMessagesTable.id),
      );
  }

  /**
   * The newest `limit` messages a context holds outside any task, newest
   * first: the sends that ran without a task, and the replies to them.
   */
  static async findContextTasklessMessages(params: {
    contextId: string;
    limit: number;
  }): Promise<A2AUsageMessageRow[]> {
    return db
      .select(messageColumns)
      .from(schema.a2aMessagesTable)
      .where(
        and(
          eq(schema.a2aMessagesTable.contextId, params.contextId),
          isNull(schema.a2aMessagesTable.taskId),
        ),
      )
      .orderBy(
        desc(schema.a2aMessagesTable.createdAt),
        desc(schema.a2aMessagesTable.id),
      )
      .limit(params.limit);
  }

  /** When the context first got a task-less message of `role` at or after `after`. */
  static async findFirstTasklessReplyAfter(params: {
    contextId: string;
    role: string;
    after: Date;
  }): Promise<Date | null> {
    const [reply] = await db
      .select({ createdAt: schema.a2aMessagesTable.createdAt })
      .from(schema.a2aMessagesTable)
      .where(
        and(
          eq(schema.a2aMessagesTable.contextId, params.contextId),
          isNull(schema.a2aMessagesTable.taskId),
          eq(schema.a2aMessagesTable.role, params.role),
          gte(schema.a2aMessagesTable.createdAt, params.after),
        ),
      )
      .orderBy(asc(schema.a2aMessagesTable.createdAt))
      .limit(1);
    return reply?.createdAt ?? null;
  }

  /**
   * Model calls recorded under these run ids. `run_id` is a value a caller of
   * the LLM proxy can set, so only rows of the organization's own agents
   * count: a foreign request that named one of these ids cannot move the
   * totals, and neither can a row whose agent is gone and so proves nothing.
   */
  static async aggregateLlmCalls(params: {
    runIds: readonly string[];
    organizationId: string;
  }): Promise<A2AUsageLlmRow[]> {
    if (params.runIds.length === 0) return [];
    const i = schema.interactionsTable;
    const count = (filter?: ReturnType<typeof sql>) =>
      (filter
        ? sql<number>`COUNT(*) FILTER (WHERE ${filter})`
        : sql<number>`COUNT(*)`
      ).mapWith(Number);
    const sum = (column: unknown, filter?: ReturnType<typeof sql>) =>
      (filter
        ? sql<number>`COALESCE(SUM(${column}) FILTER (WHERE ${filter}), 0)`
        : sql<number>`COALESCE(SUM(${column}), 0)`
      ).mapWith(Number);

    const rows = await db
      .select({
        runId: i.runId,
        agentId: i.profileId,
        delegationPath: i.externalAgentId,
        calls: count(),
        // The same split the session statistics use: an attempt a model pool
        // recovered from is a failover, not a failed request.
        failed: count(
          sql`${i.failed} AND ${i.attemptOutcome} IS DISTINCT FROM 'failed_over'`,
        ),
        failedOver: count(sql`${i.attemptOutcome} = 'failed_over'`),
        usageUnavailable: count(
          sql`${i.inputTokens} IS NULL AND ${i.outputTokens} IS NULL`,
        ),
        inputEstimatedCalls: count(sql`${i.inputTokensEstimated}`),
        inputTokens: sum(i.inputTokens),
        inputEstimatedTokens: sum(
          i.inputTokens,
          sql`${i.inputTokensEstimated}`,
        ),
        outputTokens: sum(i.outputTokens),
        cacheReadTokens: sum(i.cacheReadTokens),
        cacheWriteTokens: sum(i.cacheWriteTokens),
        cacheWrite1hTokens: sum(i.cacheWrite1hTokens),
        blockedToolCalls: sum(
          sql`(${i.toolCallBlock}->>'blockedToolCallCount')::integer`,
        ),
        firstAt: sql<Date | null>`MIN(${i.createdAt})`.mapWith(i.createdAt),
        lastAt: sql<Date | null>`MAX(${i.createdAt})`.mapWith(i.createdAt),
      })
      .from(i)
      .innerJoin(schema.agentsTable, eq(schema.agentsTable.id, i.profileId))
      .where(
        and(
          inArray(i.runId, [...params.runIds]),
          eq(schema.agentsTable.organizationId, params.organizationId),
        ),
      )
      .groupBy(i.runId, i.profileId, i.externalAgentId);

    return rows.flatMap((row) =>
      row.runId === null ? [] : [{ ...row, runId: row.runId }],
    );
  }

  /** Executed tool calls recorded under these run ids, scoped like the model calls. */
  static async aggregateToolCalls(params: {
    runIds: readonly string[];
    organizationId: string;
  }): Promise<A2AUsageToolRow[]> {
    if (params.runIds.length === 0) return [];
    const t = schema.mcpToolCallsTable;
    const rows = await db
      .select({
        runId: t.runId,
        toolName: t.toolName,
        serverName: t.mcpServerName,
        isError: t.isError,
        calls: sql<number>`COUNT(*)`.mapWith(Number),
        firstAt: sql<Date | null>`MIN(${t.createdAt})`.mapWith(t.createdAt),
        lastAt: sql<Date | null>`MAX(${t.createdAt})`.mapWith(t.createdAt),
      })
      .from(t)
      .innerJoin(schema.agentsTable, eq(schema.agentsTable.id, t.agentId))
      .where(
        and(
          inArray(t.runId, [...params.runIds]),
          eq(t.method, "tools/call"),
          eq(schema.agentsTable.organizationId, params.organizationId),
        ),
      )
      .groupBy(t.runId, t.toolName, t.mcpServerName, t.isError);

    return rows.flatMap((row) =>
      row.runId === null ? [] : [{ ...row, runId: row.runId }],
    );
  }
}

export default A2AUsageModel;
