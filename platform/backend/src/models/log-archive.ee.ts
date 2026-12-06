// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { and, eq, inArray, isNotNull, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import db, { schema } from "@/database";
import type {
  ArchivedInteractionMetadata,
  ArchivedMcpToolCallMetadata,
  LogArchiveRunStatus,
} from "@/types/log-archive.ee";
import {
  interactionBelongsToOrganization,
  mcpToolCallBelongsToOrganization,
} from "./log-organization";

/** The organization and blob provider an archived object was written to. */
export type LogArchiveWrittenTo = {
  organizationId: string;
  blobProviderId: string;
};

/**
 * The organization still archives to the provider the object was written
 * to. A delete that moved the archive elsewhere mid-run would otherwise
 * leave the row pointing at a provider about to be deleted.
 */
function stillArchivingTo(writtenTo: LogArchiveWrittenTo): SQL {
  const a = schema.logArchiveTable;
  return sql`EXISTS (
    SELECT 1 FROM ${a}
    WHERE ${a.organizationId} = ${writtenTo.organizationId}
      AND ${a.blobProviderId} = ${writtenTo.blobProviderId}::uuid
  )`;
}

/** A keyset position: the row's created_at as text (no time zone) and id. */
export type LogArchiveCursor = { createdAt: string; id: string };

/**
 * A row the archive will visit, with how many bytes its content takes in the
 * database, so a run can keep the rows it holds in memory at once bounded.
 */
export type LogArchiveCandidate = LogArchiveCursor & { bytes: number };

export type LogArchiveRow = typeof schema.logArchiveTable.$inferSelect;

/** An interaction as the archive reads it: raw columns, before decryption. */
export type ArchivableInteractionRow = {
  id: string;
  createdAt: string;
  /** Older than the organization's archive age right now. */
  due: boolean;
  /** In a session with no session_preview yet: the session list still needs its request. */
  needsPreview: boolean;
  /** A delta row of this chain still stored in Postgres continues from this row. */
  hasLiveChild: boolean;
  parentId: string | null;
  threadId: string | null;
  encryptedChatConversationId: string | null;
  type: string;
  request: unknown;
  processedRequest: unknown;
  response: unknown;
  /** The metadata the archived file carries, without the organization. */
  metadata: Omit<ArchivedInteractionMetadata, "organizationId">;
  /** Row version: the content is cleared only if the row is unchanged since. */
  xmin: string;
};

/** An MCP tool call as the archive reads it: raw columns, before decryption. */
export type ArchivableMcpToolCallRow = {
  id: string;
  createdAt: string;
  encryptedChatConversationId: string | null;
  toolCall: unknown;
  toolResult: unknown;
  /** The stored metadata the archived file carries (see the archive). */
  metadata: Omit<
    ArchivedMcpToolCallMetadata,
    "organizationId" | "toolName" | "isError"
  >;
  xmin: string;
};

/**
 * Storage for the Enterprise log archive (see log-archive/archive.ee.ts):
 * each organization's settings and progress, the per-provider tallies, and
 * the queries that find, read and clear archivable log rows.
 */
class LogArchiveModel {
  static async findByOrganization(
    organizationId: string,
  ): Promise<LogArchiveRow | null> {
    const [row] = await db
      .select()
      .from(schema.logArchiveTable)
      .where(eq(schema.logArchiveTable.organizationId, organizationId));
    return row ?? null;
  }

  /** Audit snapshot: the organization's archive settings (keyed by organization). */
  static async findByIdForAudit(
    organizationId: string,
    _orgId: string,
  ): Promise<Record<string, unknown> | null> {
    const row = await LogArchiveModel.findByOrganization(organizationId);
    return row ? { blobProviderId: row.blobProviderId } : null;
  }

  /** Organizations that picked a blob provider for the archive. */
  static async findWithProvider(): Promise<LogArchiveRow[]> {
    return db
      .select()
      .from(schema.logArchiveTable)
      .where(isNotNull(schema.logArchiveTable.blobProviderId));
  }

  static async saveSettings(params: {
    organizationId: string;
    blobProviderId: string | null;
  }): Promise<LogArchiveRow> {
    const [row] = await db
      .insert(schema.logArchiveTable)
      .values(params)
      .onConflictDoUpdate({
        target: schema.logArchiveTable.organizationId,
        set: { blobProviderId: params.blobProviderId },
      })
      .returning();
    return row;
  }

  /** Point the archive at another provider; true when it used `from`. */
  static async moveProvider(params: {
    organizationId: string;
    from: string;
    to: string;
  }): Promise<boolean> {
    const rows = await db
      .update(schema.logArchiveTable)
      .set({ blobProviderId: params.to })
      .where(
        and(
          eq(schema.logArchiveTable.organizationId, params.organizationId),
          eq(schema.logArchiveTable.blobProviderId, params.from),
        ),
      )
      .returning({ id: schema.logArchiveTable.organizationId });
    return rows.length > 0;
  }

  static async saveCursor(params: {
    organizationId: string;
    table: "interactions" | "mcpToolCalls";
    cursor: LogArchiveCursor;
  }): Promise<void> {
    const t = schema.logArchiveTable;
    await db
      .update(t)
      .set(
        params.table === "interactions"
          ? {
              interactionsCursorCreatedAt: params.cursor.createdAt,
              interactionsCursorId: params.cursor.id,
            }
          : {
              mcpToolCallsCursorCreatedAt: params.cursor.createdAt,
              mcpToolCallsCursorId: params.cursor.id,
            },
      )
      .where(eq(t.organizationId, params.organizationId));
  }

  static async finishRun(params: {
    organizationId: string;
    status: LogArchiveRunStatus;
    error: string | null;
  }): Promise<void> {
    await db
      .update(schema.logArchiveTable)
      .set({
        lastRunAt: new Date(),
        lastRunStatus: params.status,
        lastRunError: params.error,
      })
      .where(eq(schema.logArchiveTable.organizationId, params.organizationId));
  }

  /** Add to a provider's tally of rows whose content it holds. */
  static async addArchived(params: {
    organizationId: string;
    blobProviderId: string;
    interactions: number;
    mcpToolCalls: number;
  }): Promise<void> {
    if (params.interactions === 0 && params.mcpToolCalls === 0) return;
    const t = schema.logArchiveLocationsTable;
    await db
      .insert(t)
      .values(params)
      .onConflictDoUpdate({
        target: t.blobProviderId,
        set: {
          interactions: sql`${t.interactions} + ${params.interactions}`,
          mcpToolCalls: sql`${t.mcpToolCalls} + ${params.mcpToolCalls}`,
        },
      });
  }

  /** Each provider's tally in an organization, keyed by provider id. */
  static async archivedByProvider(
    organizationId: string,
  ): Promise<Map<string, { interactions: number; mcpToolCalls: number }>> {
    const t = schema.logArchiveLocationsTable;
    const rows = await db
      .select({
        blobProviderId: t.blobProviderId,
        interactions: t.interactions,
        mcpToolCalls: t.mcpToolCalls,
      })
      .from(t)
      .where(eq(t.organizationId, organizationId));
    return new Map(
      rows.map((row) => [
        row.blobProviderId,
        { interactions: row.interactions, mcpToolCalls: row.mcpToolCalls },
      ]),
    );
  }

  /**
   * Whether a log row belongs to this organization. An archive pointer sits
   * in content a client can write (a tool call's arguments), so the read
   * path checks it names the row's own organization before it touches any
   * blob provider.
   */
  static async rowBelongsToOrganization(params: {
    kind: "interaction" | "mcp_tool_call";
    id: string;
    organizationId: string;
  }): Promise<boolean> {
    const [table, belongs] =
      params.kind === "interaction"
        ? [
            schema.interactionsTable,
            interactionBelongsToOrganization(params.organizationId),
          ]
        : [
            schema.mcpToolCallsTable,
            mcpToolCallBelongsToOrganization(params.organizationId),
          ];
    const { rows } = await db.execute(sql`
      SELECT 1 FROM ${table}
      WHERE ${table.id} = ${params.id}::uuid AND ${belongs}
    `);
    return rows.length === 1;
  }

  // === interactions ===

  /**
   * The next interactions past `after` that are older than `afterDays` and
   * belong to the organization, oldest first. Ids only: content is read one
   * row at a time, since a single LLM log can be tens of megabytes.
   */
  static async interactionCandidates(params: {
    organizationId: string;
    afterDays: number;
    after: LogArchiveCursor | null;
    limit: number;
  }): Promise<LogArchiveCandidate[]> {
    const t = schema.interactionsTable;
    return candidatesPast({
      table: t,
      createdAt: t.createdAt,
      id: t.id,
      bytes: sql`coalesce(pg_column_size(${t.request}), 0)
        + coalesce(pg_column_size(${t.processedRequest}), 0)
        + coalesce(pg_column_size(${t.response}), 0)`,
      // interactions_created_at_idx is (created_at DESC NULLS LAST), which a
      // backward scan reads in this order.
      indexOrder: sql`${t.createdAt} ASC NULLS FIRST`,
      matches: interactionBelongsToOrganization(params.organizationId),
      ...params,
    });
  }

  /** One interaction of the organization with everything the archive needs. */
  static async findInteraction(params: {
    organizationId: string;
    id: string;
    afterDays: number;
  }): Promise<ArchivableInteractionRow | null> {
    const t = schema.interactionsTable;
    const { rows } = await db.execute<{
      id: string;
      created_at_text: string;
      due: boolean;
      needs_preview: boolean;
      has_live_child: boolean;
      parent_id: string | null;
      thread_id: string | null;
      encrypted_chat_conversation_id: string | null;
      type: string;
      request: unknown;
      processed_request: unknown;
      response: unknown;
      metadata: ArchivableInteractionRow["metadata"];
      xmin: string;
    }>(sql`
      SELECT ${t.id} AS id,
             ${t.createdAt}::text AS created_at_text,
             ${t.createdAt} < now()::timestamp - make_interval(days => ${params.afterDays}) AS due,
             (${t.sessionId} IS NOT NULL AND ${t.sessionPreview} IS NULL) AS needs_preview,
             ${liveChildExists(sql`${t.id}`)} AS has_live_child,
             ${t.parentId} AS parent_id,
             ${t.threadId} AS thread_id,
             ${t.encryptedChatConversationId} AS encrypted_chat_conversation_id,
             ${t.type} AS type,
             ${t.request} AS request,
             ${t.processedRequest} AS processed_request,
             ${t.response} AS response,
             json_build_object(
               'agentId', ${t.profileId},
               'userId', ${t.userId},
               'serviceAccountId', ${t.serviceAccountId},
               'runId', ${t.runId},
               -- OpenAI's "user" field names the caller's end user.
               'sessionId', CASE WHEN ${t.sessionSource} = 'openai_user' THEN NULL ELSE ${t.sessionId} END,
               'sessionSource', ${t.sessionSource},
               'source', ${t.source},
               'provider', ${t.type},
               'model', ${t.model},
               'durationMs', ${t.durationMs},
               'inputTokens', ${t.inputTokens},
               'outputTokens', ${t.outputTokens},
               'cacheReadTokens', ${t.cacheReadTokens},
               'cacheWriteTokens', ${t.cacheWriteTokens},
               'cost', ${t.cost}::text,
               'failed', ${t.failed},
               'parentId', ${t.parentId}
             ) AS metadata,
             xmin::text AS xmin
      FROM ${t}
      WHERE ${t.id} = ${params.id}::uuid
        AND ${interactionBelongsToOrganization(params.organizationId)}
    `);
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      createdAt: row.created_at_text,
      due: row.due,
      needsPreview: row.needs_preview,
      hasLiveChild: row.has_live_child,
      parentId: row.parent_id,
      threadId: row.thread_id,
      encryptedChatConversationId: row.encrypted_chat_conversation_id,
      type: row.type,
      request: row.request,
      processedRequest: row.processed_request,
      response: row.response,
      metadata: row.metadata,
      xmin: row.xmin,
    };
  }

  /**
   * Replace an interaction's content with the archive marker, if the row is
   * unchanged since it was read and no delta child still depends on its
   * stored request. `thread_id` is cleared with it: the row now holds its own
   * (archived) content, so the delta manager never rebuilds it from its
   * ancestors nor picks it as a new row's parent. Returns whether it cleared.
   */
  static async clearInteraction(params: {
    id: string;
    xmin: string;
    request: unknown;
    response: unknown;
    writtenTo: LogArchiveWrittenTo;
  }): Promise<boolean> {
    const t = schema.interactionsTable;
    const { rows } = await db.execute(sql`
      UPDATE ${t}
      SET request = ${JSON.stringify(params.request)}::jsonb,
          processed_request = NULL,
          response = ${JSON.stringify(params.response)}::jsonb,
          thread_id = NULL
      WHERE ${t.id} = ${params.id}::uuid
        AND xmin::text = ${params.xmin}
        AND NOT ${liveChildExists(sql`${params.id}::uuid`)}
        AND ${stillArchivingTo(params.writtenTo)}
      RETURNING ${t.id}
    `);
    return rows.length === 1;
  }

  // === mcp_tool_calls ===

  /**
   * Like {@link interactionCandidates} for MCP tool calls. Calls to the
   * built-in Archestra server stay: they are small, and session handoffs read
   * their arguments.
   */
  static async mcpToolCallCandidates(params: {
    organizationId: string;
    afterDays: number;
    after: LogArchiveCursor | null;
    limit: number;
  }): Promise<LogArchiveCandidate[]> {
    const t = schema.mcpToolCallsTable;
    return candidatesPast({
      table: t,
      createdAt: t.createdAt,
      id: t.id,
      bytes: sql`coalesce(pg_column_size(${t.toolCall}), 0)
        + coalesce(pg_column_size(${t.toolResult}), 0)`,
      // mcp_tool_calls_created_at_idx is (created_at), read forward.
      indexOrder: sql`${t.createdAt} ASC`,
      matches: sql`NOT ${inArray(t.mcpServerName, archestraMcpBranding.allowedServerNames)}
        AND ${mcpToolCallBelongsToOrganization(params.organizationId)}`,
      ...params,
    });
  }

  static async findMcpToolCall(
    id: string,
  ): Promise<ArchivableMcpToolCallRow | null> {
    const t = schema.mcpToolCallsTable;
    const { rows } = await db.execute<{
      id: string;
      created_at_text: string;
      encrypted_chat_conversation_id: string | null;
      tool_call: unknown;
      tool_result: unknown;
      metadata: ArchivableMcpToolCallRow["metadata"];
      xmin: string;
    }>(sql`
      SELECT ${t.id} AS id,
             ${t.createdAt}::text AS created_at_text,
             ${t.encryptedChatConversationId} AS encrypted_chat_conversation_id,
             ${t.toolCall} AS tool_call,
             ${t.toolResult} AS tool_result,
             json_build_object(
               'agentId', ${t.agentId},
               'userId', ${t.userId},
               'serviceAccountId', ${t.serviceAccountId},
               'runId', ${t.runId},
               'sessionId', ${t.sessionId},
               'source', ${t.source},
               'mcpServerName', ${t.mcpServerName},
               'method', ${t.method},
               'durationMs', ${t.durationMs},
               'llmToolCallId', ${t.llmToolCallId}
             ) AS metadata,
             xmin::text AS xmin
      FROM ${t}
      WHERE ${t.id} = ${id}::uuid
    `);
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      createdAt: row.created_at_text,
      encryptedChatConversationId: row.encrypted_chat_conversation_id,
      toolCall: row.tool_call,
      toolResult: row.tool_result,
      metadata: row.metadata,
      xmin: row.xmin,
    };
  }

  /**
   * Replace a tool call's content with the archive marker if the row is
   * unchanged since it was read. The plain tool name and error flag are
   * filled in for rows written before those columns existed, so tool usage
   * and error counts never needed the content.
   */
  static async clearMcpToolCall(params: {
    id: string;
    xmin: string;
    toolCall: unknown;
    toolResult: unknown;
    toolName: string | null;
    isError: boolean | null;
    writtenTo: LogArchiveWrittenTo;
  }): Promise<boolean> {
    const t = schema.mcpToolCallsTable;
    const { rows } = await db.execute(sql`
      UPDATE ${t}
      SET tool_call = ${jsonOrNull(params.toolCall)},
          tool_result = ${jsonOrNull(params.toolResult)},
          tool_name = COALESCE(${t.toolName}, ${params.toolName}),
          is_error = COALESCE(${t.isError}, ${params.isError})
      WHERE ${t.id} = ${params.id}::uuid
        AND xmin::text = ${params.xmin}
        AND ${stillArchivingTo(params.writtenTo)}
      RETURNING ${t.id}
    `);
    return rows.length === 1;
  }
}

export default LogArchiveModel;

// === internal ===

/**
 * The first `limit` rows past `after` that are older than `afterDays` and
 * match, in (created_at, id) order. Neither table has a (created_at, id)
 * index, and ordering by both directly makes Postgres read and sort every
 * old row: 38 s for staging's 970k interactions, past the statement timeout.
 * So the inner query walks the created_at index in order and stops at the
 * `limit`-th match; the outer one sorts only the rows up to that match's
 * created_at, ties included, which are the same first `limit` rows.
 *
 * The inner and outer queries name the same table, unaliased: the column
 * references in `matches` resolve to the innermost one, so the same filter
 * serves both.
 */
async function candidatesPast(params: {
  table: PgTable;
  createdAt: AnyPgColumn;
  id: AnyPgColumn;
  /** The row's content size as stored; reads the TOAST pointers only. */
  bytes: SQL;
  indexOrder: SQL;
  matches: SQL;
  afterDays: number;
  after: LogArchiveCursor | null;
  limit: number;
}): Promise<LogArchiveCandidate[]> {
  const { table, createdAt, id } = params;
  const older = sql`${createdAt} < now()::timestamp - make_interval(days => ${params.afterDays})
        ${afterCursor(createdAt, id, params.after)}
        AND ${params.matches}`;
  const { rows } = await db.execute<{
    id: string;
    created_at_text: string;
    bytes: string | number;
  }>(
    sql`
      SELECT ${id} AS id, ${createdAt}::text AS created_at_text,
        (${params.bytes})::bigint AS bytes
      FROM ${table}
      WHERE ${older}
        AND ${createdAt} <= (
          SELECT max(window_rows.created_at) FROM (
            SELECT ${createdAt} AS created_at FROM ${table}
            WHERE ${older}
            ORDER BY ${params.indexOrder}
            LIMIT ${params.limit}
          ) window_rows
        )
      ORDER BY ${createdAt} ASC, ${id} ASC
      LIMIT ${params.limit}
    `,
  );
  return rows.map((row) => ({
    id: row.id,
    createdAt: row.created_at_text,
    bytes: Number(row.bytes),
  }));
}

/**
 * `(created_at, id) > cursor`, with the `created_at >=` half spelled out so
 * the plain created_at index bounds the scan (neither table has a composite
 * (created_at, id) index).
 */
function afterCursor(
  createdAt: AnyPgColumn,
  id: AnyPgColumn,
  after: LogArchiveCursor | null,
): SQL {
  if (!after) return sql``;
  return sql`AND ${createdAt} >= ${after.createdAt}::timestamp
        AND (${createdAt}, ${id}) > (${after.createdAt}::timestamp, ${after.id}::uuid)`;
}

/**
 * A delta row (thread_id set) still stored in Postgres continues from `id`:
 * its request is rebuilt from `id`'s stored request, which therefore must
 * stay. An archived child has thread_id cleared, so it no longer counts.
 */
function liveChildExists(id: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${schema.interactionsTable} child
    WHERE child.parent_id = ${id} AND child.thread_id IS NOT NULL
  )`;
}

function jsonOrNull(value: unknown): SQL {
  return value === null || value === undefined
    ? sql`NULL`
    : sql`${JSON.stringify(value)}::jsonb`;
}
