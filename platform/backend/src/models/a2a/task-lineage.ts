import { and, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import db, { schema } from "@/database";
import type { A2ATaskState } from "@/types";
import { A2A_TERMINAL_TASK_STATES } from "@/types/a2a-task";

/** How deep a task's tree of delegated runs is followed. */
const MAX_LINEAGE_DEPTH = 8;

/** A run a task delegated to another agent. */
export interface A2ADelegatedRun {
  parentTaskId: string;
  taskId: string;
  contextId: string;
  agentId: string | null;
  agentName: string | null;
  state: A2ATaskState;
  stateChangedAt: Date | null;
  /** The follow-up task that delivered this run's result, once there is one. */
  followUpTaskId: string | null;
}

/** One agent's share of the model and tool use of a task and its delegated runs. */
export interface A2ATaskAgentUsage {
  rootTaskId: string;
  agentId: string | null;
  agentName: string | null;
  llmRequests: number;
  /** Prompt tokens charged at the full input rate: cache reads and writes are not in it. */
  inputTokens: number;
  /** Prompt tokens a provider served from its cache. */
  cacheReadTokens: number;
  /** Prompt tokens a provider stored in its cache, whatever their lifetime. */
  cacheWriteTokens: number;
  outputTokens: number;
  costUsd: number;
  toolCalls: number;
}

/**
 * Reads over the tree a task forms with the runs it delegated: the task, the
 * tasks whose `parent_task_id` names it, and theirs in turn.
 */
class A2ATaskLineageModel {
  /**
   * The runs each task delegated, oldest first. Only runs in a context of the
   * given actor: a reader of a task sees the children that are its own.
   */
  static async findDelegatedRuns(params: {
    parentTaskIds: string[];
    actorKind: string;
    actorId: string;
  }): Promise<A2ADelegatedRun[]> {
    if (params.parentTaskIds.length === 0) return [];
    const followUp = alias(schema.a2aTasksTable, "follow_up");
    return await db
      .select({
        parentTaskId: sql<string>`${schema.a2aTasksTable.parentTaskId}`,
        taskId: schema.a2aTasksTable.id,
        contextId: schema.a2aTasksTable.contextId,
        agentId: schema.a2aTasksTable.agentId,
        agentName: schema.agentsTable.name,
        state: schema.a2aTasksTable.state,
        stateChangedAt: schema.a2aTasksTable.stateChangedAt,
        followUpTaskId: followUp.id,
      })
      .from(schema.a2aTasksTable)
      .innerJoin(
        schema.a2aContextsTable,
        eq(schema.a2aTasksTable.contextId, schema.a2aContextsTable.id),
      )
      .leftJoin(
        schema.agentsTable,
        eq(schema.a2aTasksTable.agentId, schema.agentsTable.id),
      )
      .leftJoin(
        followUp,
        eq(followUp.followUpOfTaskId, schema.a2aTasksTable.id),
      )
      .where(
        and(
          inArray(schema.a2aTasksTable.parentTaskId, params.parentTaskIds),
          eq(schema.a2aContextsTable.actorKind, params.actorKind),
          eq(schema.a2aContextsTable.actorId, params.actorId),
        ),
      )
      .orderBy(schema.a2aTasksTable.createdAt, schema.a2aTasksTable.id);
  }

  /**
   * For follow-up tasks among the given ones: the delegated run each one
   * delivers, and the task that delegated that run.
   */
  static async findFollowUpOrigins(
    taskIds: string[],
  ): Promise<
    Array<{ taskId: string; childTaskId: string; parentTaskId: string | null }>
  > {
    if (taskIds.length === 0) return [];
    const child = alias(schema.a2aTasksTable, "child");
    return await db
      .select({
        taskId: schema.a2aTasksTable.id,
        childTaskId: child.id,
        parentTaskId: child.parentTaskId,
      })
      .from(schema.a2aTasksTable)
      .innerJoin(child, eq(child.id, schema.a2aTasksTable.followUpOfTaskId))
      .where(inArray(schema.a2aTasksTable.id, taskIds));
  }

  /**
   * Model and tool use of each task's tree, per agent. A model request and a
   * tool call each belong to one task, so nothing is counted twice. A request
   * a pool retried elsewhere is left out: its retry is the request.
   *
   * A record is matched to a task by its run ID, which a gateway client can
   * set in a header. So a record counts only if it was made after the task
   * began and by an agent of the task's organization: another tenant that
   * learns a task's ID cannot add to its totals.
   */
  static async findUsage(taskIds: string[]): Promise<A2ATaskAgentUsage[]> {
    if (taskIds.length === 0) return [];
    const tree = lineageTree(taskIds);
    const result = await db.execute<{
      root_task_id: string;
      agent_id: string | null;
      agent_name: string | null;
      llm_requests: string;
      input_tokens: string;
      cache_read_tokens: string;
      cache_write_tokens: string;
      output_tokens: string;
      cost_usd: string;
      tool_calls: string;
    }>(sql`
      ${tree},
      llm AS (
        SELECT tree.root_id, i.profile_id AS agent_id,
               COUNT(*) AS llm_requests,
               COALESCE(SUM(i.input_tokens), 0) AS input_tokens,
               COALESCE(SUM(i.cache_read_tokens), 0) AS cache_read_tokens,
               COALESCE(SUM(i.cache_write_tokens), 0) AS cache_write_tokens,
               COALESCE(SUM(i.output_tokens), 0) AS output_tokens,
               COALESCE(SUM(i.cost), 0) AS cost_usd
        FROM tree
        JOIN ${schema.a2aTasksTable} t ON t.id = tree.task_id
        JOIN ${schema.agentsTable} owner ON owner.id = t.agent_id
        JOIN ${schema.interactionsTable} i ON i.run_id = tree.task_id::text
        LEFT JOIN ${schema.agentsTable} caller ON caller.id = i.profile_id
        WHERE i.attempt_outcome IS DISTINCT FROM 'failed_over'
          AND i.created_at >= t.created_at
          AND (caller.id IS NULL OR caller.organization_id = owner.organization_id)
        GROUP BY tree.root_id, i.profile_id
      ),
      tools AS (
        SELECT tree.root_id, c.agent_id, COUNT(*) AS tool_calls
        FROM tree
        JOIN ${schema.a2aTasksTable} t ON t.id = tree.task_id
        JOIN ${schema.agentsTable} owner ON owner.id = t.agent_id
        JOIN ${schema.mcpToolCallsTable} c ON c.run_id = tree.task_id::text
        LEFT JOIN ${schema.agentsTable} caller ON caller.id = c.agent_id
        WHERE c.created_at >= t.created_at
          AND (caller.id IS NULL OR caller.organization_id = owner.organization_id)
        GROUP BY tree.root_id, c.agent_id
      )
      SELECT COALESCE(llm.root_id, tools.root_id) AS root_task_id,
             COALESCE(llm.agent_id, tools.agent_id) AS agent_id,
             a.name AS agent_name,
             COALESCE(llm.llm_requests, 0) AS llm_requests,
             COALESCE(llm.input_tokens, 0) AS input_tokens,
             COALESCE(llm.cache_read_tokens, 0) AS cache_read_tokens,
             COALESCE(llm.cache_write_tokens, 0) AS cache_write_tokens,
             COALESCE(llm.output_tokens, 0) AS output_tokens,
             COALESCE(llm.cost_usd, 0) AS cost_usd,
             COALESCE(tools.tool_calls, 0) AS tool_calls
      FROM llm
      FULL OUTER JOIN tools
        ON tools.root_id = llm.root_id
       AND tools.agent_id IS NOT DISTINCT FROM llm.agent_id
      LEFT JOIN ${schema.agentsTable} a
        ON a.id = COALESCE(llm.agent_id, tools.agent_id)
      ORDER BY root_task_id, agent_name NULLS LAST, agent_id
    `);
    return result.rows.map((row) => ({
      rootTaskId: row.root_task_id,
      agentId: row.agent_id,
      agentName: row.agent_name,
      llmRequests: Number(row.llm_requests),
      inputTokens: Number(row.input_tokens),
      cacheReadTokens: Number(row.cache_read_tokens),
      cacheWriteTokens: Number(row.cache_write_tokens),
      outputTokens: Number(row.output_tokens),
      costUsd: Number(row.cost_usd),
      toolCalls: Number(row.tool_calls),
    }));
  }

  /**
   * Model and tool use of a turn answered with a message and no task. Such a
   * turn is logged under the message ID its caller sent, which a caller picks
   * and may reuse: only this agent's records since the turn began count.
   */
  static async findMessageTurnUsage(params: {
    messageId: string;
    agentId: string;
    since: Date;
  }): Promise<Omit<A2ATaskAgentUsage, "rootTaskId" | "agentId" | "agentName">> {
    const result = await db.execute<{
      llm_requests: string;
      input_tokens: string;
      cache_read_tokens: string;
      cache_write_tokens: string;
      output_tokens: string;
      cost_usd: string;
      tool_calls: string;
    }>(sql`
      SELECT
        (SELECT COUNT(*) FROM ${schema.interactionsTable} i
          WHERE i.run_id = ${params.messageId}
            AND i.profile_id = ${params.agentId}
            AND i.created_at >= ${params.since}
            AND i.attempt_outcome IS DISTINCT FROM 'failed_over') AS llm_requests,
        (SELECT COALESCE(SUM(i.input_tokens), 0) FROM ${schema.interactionsTable} i
          WHERE i.run_id = ${params.messageId}
            AND i.profile_id = ${params.agentId}
            AND i.created_at >= ${params.since}
            AND i.attempt_outcome IS DISTINCT FROM 'failed_over') AS input_tokens,
        (SELECT COALESCE(SUM(i.cache_read_tokens), 0) FROM ${schema.interactionsTable} i
          WHERE i.run_id = ${params.messageId}
            AND i.profile_id = ${params.agentId}
            AND i.created_at >= ${params.since}
            AND i.attempt_outcome IS DISTINCT FROM 'failed_over') AS cache_read_tokens,
        (SELECT COALESCE(SUM(i.cache_write_tokens), 0) FROM ${schema.interactionsTable} i
          WHERE i.run_id = ${params.messageId}
            AND i.profile_id = ${params.agentId}
            AND i.created_at >= ${params.since}
            AND i.attempt_outcome IS DISTINCT FROM 'failed_over') AS cache_write_tokens,
        (SELECT COALESCE(SUM(i.output_tokens), 0) FROM ${schema.interactionsTable} i
          WHERE i.run_id = ${params.messageId}
            AND i.profile_id = ${params.agentId}
            AND i.created_at >= ${params.since}
            AND i.attempt_outcome IS DISTINCT FROM 'failed_over') AS output_tokens,
        (SELECT COALESCE(SUM(i.cost), 0) FROM ${schema.interactionsTable} i
          WHERE i.run_id = ${params.messageId}
            AND i.profile_id = ${params.agentId}
            AND i.created_at >= ${params.since}
            AND i.attempt_outcome IS DISTINCT FROM 'failed_over') AS cost_usd,
        (SELECT COUNT(*) FROM ${schema.mcpToolCallsTable} c
          WHERE c.run_id = ${params.messageId}
            AND c.agent_id = ${params.agentId}
            AND c.created_at >= ${params.since}) AS tool_calls
    `);
    const [row] = result.rows;
    return {
      llmRequests: Number(row.llm_requests),
      inputTokens: Number(row.input_tokens),
      cacheReadTokens: Number(row.cache_read_tokens),
      cacheWriteTokens: Number(row.cache_write_tokens),
      outputTokens: Number(row.output_tokens),
      costUsd: Number(row.cost_usd),
      toolCalls: Number(row.tool_calls),
    };
  }

  /** The tasks, of those given, whose tree still has work that has not ended. */
  static async findTasksWithUnfinishedWork(
    taskIds: string[],
  ): Promise<Set<string>> {
    if (taskIds.length === 0) return new Set();
    const result = await db.execute<{ root_id: string }>(sql`
      ${lineageTree(taskIds)}
      SELECT DISTINCT tree.root_id
      FROM tree
      JOIN ${schema.a2aTasksTable} t ON t.id = tree.task_id
      WHERE t.state NOT IN (${sql.join(
        A2A_TERMINAL_TASK_STATES.map((state) => sql`${state}`),
        sql`, `,
      )})
    `);
    return new Set(result.rows.map((row) => row.root_id));
  }
}

export default A2ATaskLineageModel;

// === Internal helpers ===

/**
 * `WITH RECURSIVE tree(root_id, task_id, depth)`: each given task with every
 * task below it. The depth cap bounds a tree whatever shape its rows take.
 */
function lineageTree(taskIds: string[]) {
  return sql`
    WITH RECURSIVE tree(root_id, task_id, depth) AS (
      SELECT id, id, 0
      FROM ${schema.a2aTasksTable}
      WHERE id IN (${sql.join(
        taskIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
      UNION ALL
      SELECT tree.root_id, t.id, tree.depth + 1
      FROM ${schema.a2aTasksTable} t
      JOIN tree ON t.parent_task_id = tree.task_id
      WHERE tree.depth < ${MAX_LINEAGE_DEPTH}
    )`;
}
