import {
  type CursorQuery,
  isLogArchived,
  type PaginationQuery,
  redactCatalogToolArguments,
} from "@archestra/shared";
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import {
  decryptMcpToolCallContent,
  encryptMcpToolCallContent,
  readMcpToolCallRow,
} from "@/content-encryption/audit-rows";
import type { EncryptedChatAuditContext } from "@/content-encryption/encrypted-chat";
// oxlint-disable-next-line no-restricted-imports -- dual-licensed; no-ops when the feature is off
import { isContentEncryptionEnabled } from "@/content-encryption/index.ee";
import db, { schema } from "@/database";
import {
  type CursorPaginatedResult,
  createCursorPaginatedResult,
  createPaginatedResult,
  decodeCursor,
  type PaginatedResult,
} from "@/database/utils/pagination";
import {
  resolveLogContentMode,
  withholdToolCallContent,
  withoutToolCallMedia,
} from "@/log-content";
import type { InsertMcpToolCall, McpToolCall, SortingQuery } from "@/types";
import { escapeLikePattern } from "@/utils/sql-search";
import AgentModel from "./agent";
import AgentTeamModel from "./agent-team";
import AgentUsageModel from "./agent-usage";
import {
  interactionBelongsToOrganization,
  mcpToolCallBelongsToOrganization,
} from "./log-organization";
import { MCP_TOOL_CALL_TOOL_NAME } from "./mcp-tool-call-name";
import OrganizationModel from "./organization";
import { port } from "./ports";

/**
 * Builds a search condition for MCP tool calls across server name, method,
 * tool name, arguments, and result. Under content encryption the tool_call
 * and tool_result columns store ciphertext, so search degrades to the
 * metadata columns (server name + method) — same pattern as conversation
 * search degrading to titles.
 */
function buildMcpToolCallSearchCondition(search: string) {
  const searchPattern = `%${escapeLikePattern(search)}%`;
  const searchContent = !isContentEncryptionEnabled();
  return or(
    ilike(schema.mcpToolCallsTable.mcpServerName, searchPattern),
    ilike(schema.mcpToolCallsTable.method, searchPattern),
    ilike(schema.mcpToolCallsTable.runId, searchPattern),
    ...(searchContent
      ? [
          sql`${schema.mcpToolCallsTable.toolCall}->>'name' ILIKE ${searchPattern}`,
          sql`(${schema.mcpToolCallsTable.toolCall}->'arguments')::text ILIKE ${searchPattern}`,
          sql`${schema.mcpToolCallsTable.toolResult}::text ILIKE ${searchPattern}`,
        ]
      : []),
  );
}

/**
 * MCP tool-call log rows.
 *
 * Session links: `session_id` / `llm_tool_call_id` are written only from an
 * exact signal (see the schema). A `tools/call` row written without a session
 * but with a `run_id` is linked at read time instead: when the organization's
 * interactions for that run — the caller's own, for a caller limited to their
 * own logs — carry exactly one session id, that is the row's `sessionId`. A
 * run spread over several sessions links to none, since nothing says which of
 * its turns issued the call. Reads resolve every row of a page in one query,
 * and the `sessionId` list filter applies the same rule, so a row is listed
 * under a session exactly when it reports that session.
 */
class McpToolCallModel {
  /**
   * @param auditContext when present, this tool call belongs to an encrypted-chat
   * conversation: `toolCall`/`toolResult` are encrypted under that
   * conversation's browser-held key and the row is stamped with the
   * discriminator, instead of the server key (or plaintext).
   */
  static async create(
    data: InsertMcpToolCall,
    auditContext?: EncryptedChatAuditContext | null,
  ) {
    // Enforced here, the one place every MCP log row is written, so no caller
    // can store content the deployment's Log Content mode withholds.
    const withheld = resolveLogContentMode() === "metadata_only";
    // Media is kept out here too when the organization turned off "Keep media
    // in logs": an image a tool returned is media like one a model drew.
    const keepMedia =
      withheld ||
      ((data.agentId
        ? (await AgentModel.findLogSettings(data.agentId)).keepMediaInLogs
        : null) ??
        (await OrganizationModel.keepsMediaInLogs({ appId: data.appId })));
    // A withheld row holds no content to encrypt under a conversation key, so
    // it is written like the encrypted-chat fallback: unkeyed, marker in place.
    const audit = withheld ? null : (auditContext ?? null);
    const [mcpToolCall] = await db
      .insert(schema.mcpToolCallsTable)
      // Spread first: the encrypt helper mutates in place, and callers must
      // keep their plaintext copy (e.g. to build the JSON-RPC response).
      .values({
        ...encryptMcpToolCallContent(
          withheld
            ? withholdToolCallContent(data)
            : redactToolCallArguments(
                keepMedia ? { ...data } : withoutToolCallMedia(data),
              ),
          audit,
        ),
        ...toolCallOutcomeColumns(data, audit !== null),
      })
      .returning();
    AgentUsageModel.recordUseInBackground({
      agentId: mcpToolCall.agentId,
      usedAt: mcpToolCall.createdAt,
    });

    // Decrypting on a write path is only safe because the key came from this
    // caller. A read path that might meet a row keyed to a conversation it
    // cannot open must go through the locked-row guards instead.
    return decryptMcpToolCallContent(mcpToolCall, audit);
  }

  /**
   * Find all MCP tool calls with pagination and sorting support
   */
  static async findAllPaginated(
    pagination: PaginationQuery,
    sorting?: SortingQuery,
    userId?: string,
    isMcpServerAdmin?: boolean,
    filters?: {
      organizationId?: string;
      startDate?: Date;
      endDate?: Date;
      search?: string;
      /** Narrow to rows attributed to this user (the own-logs log:read view). */
      ownUserId?: string;
      /** Narrow to rows linked to this LLM session (see the class doc). */
      sessionId?: string;
    },
  ): Promise<PaginatedResult<McpToolCall>> {
    // Determine the ORDER BY clause based on sorting params
    const orderByClause = McpToolCallModel.getOrderByClause(sorting);

    const conditions = await McpToolCallModel.buildListConditions(
      userId,
      isMcpServerAdmin,
      filters,
    );
    if (conditions === null) {
      return createPaginatedResult([], 0, pagination);
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [data, [{ total }]] = await Promise.all([
      db
        .select({
          ...getTableColumns(schema.mcpToolCallsTable),
          userName: schema.usersTable.name,
          agentDeletedAt: schema.agentsTable.deletedAt,
          appName: schema.appsTable.name,
          appDeletedAt: schema.appsTable.deletedAt,
        })
        .from(schema.mcpToolCallsTable)
        .leftJoin(
          schema.usersTable,
          eq(schema.mcpToolCallsTable.userId, schema.usersTable.id),
        )
        .leftJoin(
          schema.agentsTable,
          eq(schema.mcpToolCallsTable.agentId, schema.agentsTable.id),
        )
        .leftJoin(
          schema.appsTable,
          eq(schema.mcpToolCallsTable.appId, schema.appsTable.id),
        )
        .where(whereClause)
        .orderBy(orderByClause)
        .limit(pagination.limit)
        .offset(pagination.offset),
      db
        .select({ total: count() })
        .from(schema.mcpToolCallsTable)
        .where(whereClause),
    ]);

    return createPaginatedResult(
      await McpToolCallModel.withRunSessions(
        data.map((row) => toVisibleMcpToolCall(readMcpToolCallRow(row))),
        filters,
      ),
      Number(total),
      pagination,
    );
  }

  /**
   * The same listing, walked by cursor instead of offset.
   *
   * Drops the `count()` that scanned every visible row on each page load to
   * render a page number, and drops the offset, so a page deep in the log
   * costs what the first page costs.
   *
   * Ordered by `(created_at, id)` only. The offset method's other sort
   * columns are deliberately not carried over: none of them is indexed, and
   * several are nullable, which a keyset predicate handles badly — a NULL on
   * either side makes the row comparison NULL and silently truncates the
   * walk. The cursor listing supports an exact server-name filter instead.
   */
  static async findAllCursorPaginated(
    cursorQuery: CursorQuery,
    userId?: string,
    isMcpServerAdmin?: boolean,
    filters?: {
      organizationId?: string;
      agentId?: string;
      startDate?: Date;
      endDate?: Date;
      mcpServerName?: string;
      /** Narrow to rows attributed to this user (the own-logs log:read view). */
      ownUserId?: string;
      /** Narrow to rows linked to this LLM session (see the class doc). */
      sessionId?: string;
    },
  ): Promise<CursorPaginatedResult<McpToolCall>> {
    const { limit, cursor } = cursorQuery;

    const conditions = await McpToolCallModel.buildListConditions(
      userId,
      isMcpServerAdmin,
      filters,
    );
    if (conditions === null) {
      return createCursorPaginatedResult([], cursorQuery, () => ({
        value: "",
        id: "",
      }));
    }

    // An unreadable cursor is treated as no cursor, so a stale or truncated
    // link lands on the newest page rather than erroring.
    const position = decodeCursor(cursor);
    if (position) {
      const at = new Date(position.value);
      if (!Number.isNaN(at.getTime())) {
        const keyset = sql`(${schema.mcpToolCallsTable.createdAt}, ${schema.mcpToolCallsTable.id})`;
        conditions.push(
          sql`${keyset} < (${position.value}::timestamp, ${position.id}::uuid)`,
        );
      }
    }

    const rows = await db
      .select({
        ...getTableColumns(schema.mcpToolCallsTable),
        userName: schema.usersTable.name,
        agentDeletedAt: schema.agentsTable.deletedAt,
        appName: schema.appsTable.name,
        appDeletedAt: schema.appsTable.deletedAt,
      })
      .from(schema.mcpToolCallsTable)
      .leftJoin(
        schema.usersTable,
        eq(schema.mcpToolCallsTable.userId, schema.usersTable.id),
      )
      .leftJoin(
        schema.agentsTable,
        eq(schema.mcpToolCallsTable.agentId, schema.agentsTable.id),
      )
      .leftJoin(
        schema.appsTable,
        eq(schema.mcpToolCallsTable.appId, schema.appsTable.id),
      )
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(
        desc(schema.mcpToolCallsTable.createdAt),
        desc(schema.mcpToolCallsTable.id),
      )
      // One more than the page needs: its presence answers "is there another
      // page", replacing the count this method no longer runs.
      .limit(limit + 1);

    return createCursorPaginatedResult(
      await McpToolCallModel.withRunSessions(
        rows.map((row) => toVisibleMcpToolCall(readMcpToolCallRow(row))),
        filters,
      ),
      cursorQuery,
      (row) => ({ value: row.createdAt.toISOString(), id: row.id }),
    );
  }

  /**
   * Helper to get the appropriate ORDER BY clause based on sorting params
   */
  private static getOrderByClause(sorting?: SortingQuery) {
    const direction = sorting?.sortDirection === "asc" ? asc : desc;

    switch (sorting?.sortBy) {
      case "createdAt":
        return direction(schema.mcpToolCallsTable.createdAt);
      case "agentId":
        return direction(schema.mcpToolCallsTable.agentId);
      case "mcpServerName":
        return direction(schema.mcpToolCallsTable.mcpServerName);
      case "method":
        return direction(schema.mcpToolCallsTable.method);
      default:
        // Default: newest first
        return desc(schema.mcpToolCallsTable.createdAt);
    }
  }

  /**
   * Access-control and filter predicates shared by both listing methods, so
   * the offset and cursor paths cannot drift into showing different rows.
   *
   * Returns null when the caller can reach no agents at all. That is distinct
   * from an empty predicate list, which means "no filters, show everything" —
   * conflating the two would turn a permission denial into a full listing.
   */
  private static async buildListConditions(
    userId?: string,
    isMcpServerAdmin?: boolean,
    filters?: {
      organizationId?: string;
      agentId?: string;
      startDate?: Date;
      endDate?: Date;
      search?: string;
      mcpServerName?: string;
      ownUserId?: string;
      sessionId?: string;
    },
  ): Promise<SQL[] | null> {
    const conditions: SQL[] = [];

    if (filters?.organizationId) {
      conditions.push(mcpToolCallBelongsToOrganization(filters.organizationId));
    }

    if (filters?.agentId) {
      conditions.push(eq(schema.mcpToolCallsTable.agentId, filters.agentId));
    }
    if (filters?.ownUserId) {
      conditions.push(eq(schema.mcpToolCallsTable.userId, filters.ownUserId));
    }
    if (filters?.mcpServerName) {
      conditions.push(
        eq(schema.mcpToolCallsTable.mcpServerName, filters.mcpServerName),
      );
    }
    if (filters?.sessionId) {
      conditions.push(
        await McpToolCallModel.linkedToSessionCondition({
          sessionId: filters.sessionId,
          organizationId: filters.organizationId,
          ownUserId: filters.ownUserId,
        }),
      );
    }

    if (userId && !isMcpServerAdmin) {
      const accessibleAgentIds = await AgentTeamModel.getUserAccessibleAgentIds(
        userId,
        false,
      );

      if (accessibleAgentIds.length === 0) {
        return null;
      }

      conditions.push(
        inArray(schema.mcpToolCallsTable.agentId, accessibleAgentIds),
      );
    }

    if (filters?.startDate) {
      conditions.push(
        gte(schema.mcpToolCallsTable.createdAt, filters.startDate),
      );
    }
    if (filters?.endDate) {
      conditions.push(lte(schema.mcpToolCallsTable.createdAt, filters.endDate));
    }

    // Free-text search across mcpServerName, toolCall.name, toolCall.arguments
    if (filters?.search) {
      const searchCondition = buildMcpToolCallSearchCondition(filters.search);
      if (searchCondition) {
        conditions.push(searchCondition);
      }
    }

    return conditions;
  }

  /**
   * @param idOrScope with a scope, `ownUserId` limits run-based session
   * resolution to that user's interactions, as their own-logs view requires.
   */
  /**
   * The session's tool calls that carry the model's call id, as `{id,
   * llmToolCallId, toolName}`: what guardrail records (keyed by that call id)
   * are matched against.
   */
  static async findModelCallIdsBySession(params: {
    organizationId: string;
    sessionId: string;
  }): Promise<
    { id: string; llmToolCallId: string; toolName: string | null }[]
  > {
    const rows = await db
      .select({
        id: schema.mcpToolCallsTable.id,
        llmToolCallId: schema.mcpToolCallsTable.llmToolCallId,
        toolName: MCP_TOOL_CALL_TOOL_NAME,
      })
      .from(schema.mcpToolCallsTable)
      .where(
        and(
          eq(schema.mcpToolCallsTable.sessionId, params.sessionId),
          isNotNull(schema.mcpToolCallsTable.llmToolCallId),
          mcpToolCallBelongsToOrganization(params.organizationId),
        ),
      );
    return rows.flatMap((row) =>
      row.llmToolCallId
        ? [
            {
              id: row.id,
              llmToolCallId: row.llmToolCallId,
              toolName: row.toolName,
            },
          ]
        : [],
    );
  }

  /**
   * The logged `yell` calls of the given LLM sessions, oldest first: what a
   * yell links to in the session trace.
   */
  static async findYellCallsBySessions(params: {
    organizationId: string;
    sessionIds: string[];
  }): Promise<
    {
      id: string;
      sessionId: string;
      llmToolCallId: string | null;
      createdAt: Date;
    }[]
  > {
    if (params.sessionIds.length === 0) return [];
    const table = schema.mcpToolCallsTable;
    const rows = await db
      .select({
        id: table.id,
        sessionId: table.sessionId,
        llmToolCallId: table.llmToolCallId,
        createdAt: table.createdAt,
      })
      .from(table)
      .where(
        and(
          inArray(table.sessionId, params.sessionIds),
          sql`${MCP_TOOL_CALL_TOOL_NAME} LIKE '%\\_\\_yell'`,
          mcpToolCallBelongsToOrganization(params.organizationId),
        ),
      )
      .orderBy(asc(table.createdAt));
    return rows.flatMap((row) =>
      row.sessionId ? [{ ...row, sessionId: row.sessionId }] : [],
    );
  }

  /**
   * A session's gateway calls to the named tools, oldest first, with their
   * arguments and results readable (a locked row keeps its sentinel). Only
   * calls the Archestra server ran count, so another server's tool of the
   * same short name never matches. `userId` limits them to that user's calls,
   * and `since` to calls made from then on.
   */
  static async findArchestraCallsBySession(params: {
    organizationId: string;
    sessionId: string;
    toolNames: string[];
    includeAgentDelegations?: boolean;
    userId?: string;
    since?: Date;
    limit: number;
  }): Promise<
    {
      id: string;
      toolName: string | null;
      toolCall: unknown;
      toolResult: unknown;
      isError: boolean | null;
      createdAt: Date;
    }[]
  > {
    if (params.toolNames.length === 0 && !params.includeAgentDelegations)
      return [];
    const table = schema.mcpToolCallsTable;
    const toolNameFilter =
      params.includeAgentDelegations && params.toolNames.length > 0
        ? or(
            inArray(MCP_TOOL_CALL_TOOL_NAME, params.toolNames),
            sql`${MCP_TOOL_CALL_TOOL_NAME} LIKE 'agent\\_\\_%'`,
          )
        : params.includeAgentDelegations
          ? sql`${MCP_TOOL_CALL_TOOL_NAME} LIKE 'agent\\_\\_%'`
          : inArray(MCP_TOOL_CALL_TOOL_NAME, params.toolNames);
    const rows = await db
      .select({
        id: table.id,
        toolName: MCP_TOOL_CALL_TOOL_NAME,
        toolCall: table.toolCall,
        toolResult: table.toolResult,
        isError: table.isError,
        encryptedChatConversationId: table.encryptedChatConversationId,
        createdAt: table.createdAt,
      })
      .from(table)
      .where(
        and(
          eq(table.sessionId, params.sessionId),
          inArray(table.mcpServerName, archestraMcpBranding.allowedServerNames),
          toolNameFilter,
          ...(params.userId ? [eq(table.userId, params.userId)] : []),
          ...(params.since ? [gte(table.createdAt, params.since)] : []),
          mcpToolCallBelongsToOrganization(params.organizationId),
        ),
      )
      .orderBy(asc(table.createdAt))
      .limit(params.limit);
    return rows.map((row) => {
      const { encryptedChatConversationId: _locked, ...readable } =
        readMcpToolCallRow(row);
      return readable;
    });
  }

  static async findById(
    idOrScope:
      | string
      | { id: string; organizationId: string; ownUserId?: string },
    userId?: string,
    isMcpServerAdmin?: boolean,
  ): Promise<McpToolCall | null> {
    const id = typeof idOrScope === "string" ? idOrScope : idOrScope.id;
    const organizationId =
      typeof idOrScope === "string" ? undefined : idOrScope.organizationId;
    const ownUserId =
      typeof idOrScope === "string" ? undefined : idOrScope.ownUserId;
    const [mcpToolCall] = await db
      .select({
        ...getTableColumns(schema.mcpToolCallsTable),
        userName: schema.usersTable.name,
        agentDeletedAt: schema.agentsTable.deletedAt,
        appName: schema.appsTable.name,
        appDeletedAt: schema.appsTable.deletedAt,
      })
      .from(schema.mcpToolCallsTable)
      .leftJoin(
        schema.usersTable,
        eq(schema.mcpToolCallsTable.userId, schema.usersTable.id),
      )
      .leftJoin(
        schema.agentsTable,
        eq(schema.mcpToolCallsTable.agentId, schema.agentsTable.id),
      )
      .leftJoin(
        schema.appsTable,
        eq(schema.mcpToolCallsTable.appId, schema.appsTable.id),
      )
      .where(
        and(
          eq(schema.mcpToolCallsTable.id, id),
          ...(organizationId
            ? [mcpToolCallBelongsToOrganization(organizationId)]
            : []),
        ),
      );

    if (!mcpToolCall) {
      return null;
    }

    // Check access control for non-MCP server admins
    if (userId && !isMcpServerAdmin) {
      // If agentId is null (agent was deleted), only admins can see the tool call
      if (!mcpToolCall.agentId) {
        return null;
      }
      const hasAccess = await AgentTeamModel.userHasAgentAccess({
        userId: userId,
        agentId: mcpToolCall.agentId,
        isAgentAdmin: false,
      });
      if (!hasAccess) {
        return null;
      }
    }

    const readable = readMcpToolCallRow(mcpToolCall);
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    // After the access check: only a reader of the row reads its archive.
    if (
      isLogArchived(readable.toolResult) ||
      isLogArchived(
        (readable.toolCall as { arguments?: unknown } | null)?.arguments,
      )
    ) {
      const archive = await port("archivedLogContent");
      await archive.loadArchivedMcpToolCallContent(readable);
    }
    // SPDX-SnippetEnd
    const [visible] = await McpToolCallModel.withRunSessions(
      [toVisibleMcpToolCall(readable)],
      { organizationId, ownUserId },
    );
    return visible;
  }

  static async getAllMcpToolCallsForAgent(
    agentId: string,
    whereClauses?: SQL[],
  ) {
    const rows = await db
      .select()
      .from(schema.mcpToolCallsTable)
      .where(
        and(
          eq(schema.mcpToolCallsTable.agentId, agentId),
          ...(whereClauses ?? []),
        ),
      )
      .orderBy(asc(schema.mcpToolCallsTable.createdAt));
    return rows.map(readMcpToolCallRow);
  }

  /**
   * Get all MCP tool calls for an agent with pagination and sorting support
   */
  static async getAllMcpToolCallsForAgentPaginated(
    agentId: string,
    pagination: PaginationQuery,
    sorting?: SortingQuery,
    whereClauses?: SQL[],
    filters?: {
      startDate?: Date;
      endDate?: Date;
      search?: string;
      /** Narrow to rows attributed to this user (the own-logs log:read view). */
      ownUserId?: string;
    },
  ): Promise<PaginatedResult<McpToolCall>> {
    // Build conditions array
    const conditions: SQL[] = [eq(schema.mcpToolCallsTable.agentId, agentId)];
    if (filters?.ownUserId) {
      conditions.push(eq(schema.mcpToolCallsTable.userId, filters.ownUserId));
    }

    // Add any custom where clauses
    if (whereClauses && whereClauses.length > 0) {
      conditions.push(...whereClauses);
    }

    // Date range filter
    if (filters?.startDate) {
      conditions.push(
        gte(schema.mcpToolCallsTable.createdAt, filters.startDate),
      );
    }
    if (filters?.endDate) {
      conditions.push(lte(schema.mcpToolCallsTable.createdAt, filters.endDate));
    }

    // Free-text search filter (case-insensitive)
    // Searches across: mcpServerName, toolCall.name, toolCall.arguments
    if (filters?.search) {
      const searchCondition = buildMcpToolCallSearchCondition(filters.search);
      if (searchCondition) {
        conditions.push(searchCondition);
      }
    }

    const whereCondition = and(...conditions);

    const orderByClause = McpToolCallModel.getOrderByClause(sorting);

    const [data, [{ total }]] = await Promise.all([
      db
        .select({
          ...getTableColumns(schema.mcpToolCallsTable),
          userName: schema.usersTable.name,
          // Agent-scoped rows are never app-owned; select the column anyway so
          // rows satisfy the McpToolCall contract (appName is non-optional).
          appName: sql<string | null>`null`,
        })
        .from(schema.mcpToolCallsTable)
        .leftJoin(
          schema.usersTable,
          eq(schema.mcpToolCallsTable.userId, schema.usersTable.id),
        )
        .where(whereCondition)
        .orderBy(orderByClause)
        .limit(pagination.limit)
        .offset(pagination.offset),
      db
        .select({ total: count() })
        .from(schema.mcpToolCallsTable)
        .where(whereCondition),
    ]);

    return createPaginatedResult(
      data.map(readMcpToolCallRow) as McpToolCall[],
      Number(total),
      pagination,
    );
  }

  static async getCount() {
    const [result] = await db
      .select({ total: count() })
      .from(schema.mcpToolCallsTable);
    return result.total;
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  /**
   * Enterprise data-retention sweep: delete tool-call rows older than the
   * retention window in bounded batches. Batches stay small because the GIN
   * trigram indexes (method, server name, and — outside content encryption,
   * which drops it — tool_result) make bulk deletes substantially more
   * expensive than the row count suggests. SQL-side cutoff for the same
   * timestamp-without-time-zone reason as the interactions sweep.
   */
  static async deleteExpired(params: {
    retentionDays: number;
    batchSize?: number;
    maxBatches?: number;
  }): Promise<number> {
    const batchSize = params.batchSize ?? 500;
    const maxBatches = params.maxBatches ?? 1000;
    let totalDeleted = 0;

    for (let batch = 0; batch < maxBatches; batch++) {
      const result = await db.execute<{ deleted: number }>(sql`
        WITH fence AS (
          SELECT id
          FROM ${schema.mcpToolCallsTable}
          WHERE created_at < now()::timestamp - make_interval(days => ${params.retentionDays})
          LIMIT ${batchSize}
        ),
        removed AS (
          DELETE FROM ${schema.mcpToolCallsTable}
          WHERE id IN (SELECT id FROM fence)
          RETURNING 1
        )
        SELECT COUNT(*)::int AS deleted FROM removed
      `);
      const deleted = Number(result.rows[0]?.deleted ?? 0);
      totalDeleted += deleted;
      if (deleted < batchSize) break;
    }

    return totalDeleted;
  }
  // SPDX-SnippetEnd

  /**
   * Outcomes of the `tools/call` rows linked to a session (see the class
   * doc), optionally only those of one run, read from the plaintext
   * `is_error` column so they survive Metadata only logging. `unknown` counts
   * rows logged before outcomes were recorded.
   */
  static async countToolOutcomes(params: {
    organizationId: string;
    sessionId: string;
    runId?: string;
    ownUserId?: string;
    ownServiceAccountId?: string;
  }): Promise<{ succeeded: number; failed: number; unknown: number }> {
    const t = schema.mcpToolCallsTable;
    const [row] = await db
      .select({
        succeeded: sql<number>`COUNT(*) FILTER (WHERE ${t.isError} = false)`,
        failed: sql<number>`COUNT(*) FILTER (WHERE ${t.isError} = true)`,
        unknown: sql<number>`COUNT(*) FILTER (WHERE ${t.isError} IS NULL)`,
      })
      .from(t)
      .where(
        and(
          mcpToolCallBelongsToOrganization(params.organizationId),
          eq(t.method, "tools/call"),
          await McpToolCallModel.linkedToSessionCondition({
            sessionId: params.sessionId,
            organizationId: params.organizationId,
            ownUserId: params.ownUserId,
            ownServiceAccountId: params.ownServiceAccountId,
          }),
          params.runId ? eq(t.runId, params.runId) : undefined,
          params.ownUserId ? eq(t.userId, params.ownUserId) : undefined,
          params.ownServiceAccountId
            ? eq(t.serviceAccountId, params.ownServiceAccountId)
            : undefined,
        ),
      );
    return {
      succeeded: Number(row?.succeeded ?? 0),
      failed: Number(row?.failed ?? 0),
      unknown: Number(row?.unknown ?? 0),
    };
  }

  /**
   * Fills in `sessionId` for rows linked only by run id (see the class doc),
   * resolving every such row of the page in one grouped query.
   */
  private static async withRunSessions(
    rows: McpToolCall[],
    scope?: { organizationId?: string; ownUserId?: string },
  ): Promise<McpToolCall[]> {
    const runIds = [
      ...new Set(
        rows.flatMap((row) =>
          isRunLinkable(row) && row.runId ? [row.runId] : [],
        ),
      ),
    ];
    if (runIds.length === 0) return rows;

    const sessionByRun = await McpToolCallModel.singleSessionByRun({
      runCondition: inArray(schema.interactionsTable.runId, runIds),
      ...scope,
    });
    return rows.map((row) => {
      const sessionId =
        isRunLinkable(row) && row.runId
          ? sessionByRun.get(row.runId)
          : undefined;
      return sessionId ? { ...row, sessionId } : row;
    });
  }

  /**
   * Rows linked to `sessionId`: stored on the row, or resolved through the
   * row's run. The session's runs are resolved first, so both branches of the
   * predicate stay on their own index.
   */
  private static async linkedToSessionCondition(params: {
    sessionId: string;
    organizationId?: string;
    ownUserId?: string;
    ownServiceAccountId?: string;
  }): Promise<SQL> {
    const { sessionId, ...scope } = params;
    const sessionRuns = db
      .selectDistinct({ runId: schema.interactionsTable.runId })
      .from(schema.interactionsTable)
      .where(
        and(
          eq(schema.interactionsTable.sessionId, sessionId),
          sql`${schema.interactionsTable.runId} IS NOT NULL`,
          ...interactionScopeConditions(scope),
        ),
      );
    const sessionByRun = await McpToolCallModel.singleSessionByRun({
      runCondition: inArray(schema.interactionsTable.runId, sessionRuns),
      ...scope,
    });
    // A run that also carries other sessions resolves to none of them.
    const runIds = [...sessionByRun].flatMap(([runId, resolved]) =>
      resolved === sessionId ? [runId] : [],
    );

    const stored = eq(schema.mcpToolCallsTable.sessionId, sessionId);
    if (runIds.length === 0) return stored;
    return or(
      stored,
      and(
        isNull(schema.mcpToolCallsTable.sessionId),
        eq(schema.mcpToolCallsTable.method, "tools/call"),
        inArray(schema.mcpToolCallsTable.runId, runIds),
      ),
    ) as SQL;
  }

  /**
   * The one session id the visible interactions of each matching run carry.
   * Runs with no session, or with more than one, are absent.
   */
  private static async singleSessionByRun(params: {
    runCondition: SQL;
    organizationId?: string;
    ownUserId?: string;
    ownServiceAccountId?: string;
  }): Promise<Map<string, string>> {
    const { runCondition, ...scope } = params;
    const rows = await db
      .select({
        runId: schema.interactionsTable.runId,
        sessionId: sql<string>`min(${schema.interactionsTable.sessionId})`,
      })
      .from(schema.interactionsTable)
      .where(
        and(
          runCondition,
          sql`${schema.interactionsTable.sessionId} IS NOT NULL`,
          ...interactionScopeConditions(scope),
        ),
      )
      .groupBy(schema.interactionsTable.runId)
      .having(sql`count(DISTINCT ${schema.interactionsTable.sessionId}) = 1`);

    const sessionByRun = new Map<string, string>();
    for (const row of rows) {
      if (row.runId) sessionByRun.set(row.runId, row.sessionId);
    }
    return sessionByRun;
  }
}

export default McpToolCallModel;

function toVisibleMcpToolCall(
  row: McpToolCall & {
    agentDeletedAt?: Date | null;
    appDeletedAt?: Date | null;
  },
): McpToolCall {
  const {
    agentDeletedAt: _agentDeletedAt,
    appDeletedAt: _appDeletedAt,
    ...toolCall
  } = row;

  return {
    ...toolCall,
    // Null out references to soft-deleted owners so consumers can't resolve
    // them; ownerType still tells which kind of owner made the call.
    agentId: row.agentDeletedAt ? null : toolCall.agentId,
    appId: row.appDeletedAt ? null : toolCall.appId,
    appName: row.appDeletedAt ? null : toolCall.appName,
  };
}

/** Only a tool call is ever linked to a session through its run. */
function isRunLinkable(row: McpToolCall): boolean {
  return row.sessionId === null && row.method === "tools/call";
}

/**
 * The interactions a session link may be read from: the organization's, and
 * only the caller's own when their view is limited to their own logs, so a
 * link never reveals a session the caller could not open.
 */
function interactionScopeConditions(scope: {
  organizationId?: string;
  ownUserId?: string;
  ownServiceAccountId?: string;
}): SQL[] {
  return [
    ...(scope.organizationId
      ? [interactionBelongsToOrganization(scope.organizationId)]
      : []),
    ...(scope.ownUserId
      ? [eq(schema.interactionsTable.userId, scope.ownUserId)]
      : []),
    ...(scope.ownServiceAccountId
      ? [
          eq(
            schema.interactionsTable.serviceAccountId,
            scope.ownServiceAccountId,
          ),
        ]
      : []),
  ];
}

/**
 * Strips credential values out of the logged arguments. Reassigns `toolCall`
 * rather than editing it, so the caller's plaintext copy — which the gateway
 * still needs for its JSON-RPC response — is left intact.
 */
function redactToolCallArguments(values: InsertMcpToolCall): InsertMcpToolCall {
  const toolCall = values.toolCall;
  if (!toolCall?.arguments) return values;

  const redacted = redactCatalogToolArguments(toolCall.arguments);
  // Same reference back means nothing matched; skip the rewrite entirely.
  if (redacted === toolCall.arguments) return values;

  values.toolCall = { ...toolCall, arguments: redacted };
  return values;
}

/**
 * The plaintext `tool_name`/`is_error` columns for a row, read from the
 * caller's plaintext before any encryption or withholding. Only `tools/call`
 * rows have an outcome. An encrypted-chat row keeps its outcome but not its
 * tool name: what the conversation did is content the server must not read.
 */
function toolCallOutcomeColumns(
  data: InsertMcpToolCall,
  isEncryptedChat: boolean,
): { toolName: string | null; isError: boolean | null } {
  if (data.method !== "tools/call") return { toolName: null, isError: null };
  const result = data.toolResult;
  const isError =
    typeof result === "object" &&
    result !== null &&
    "isError" in result &&
    result.isError === true;
  return {
    toolName: isEncryptedChat ? null : (data.toolCall?.name ?? null),
    isError,
  };
}
