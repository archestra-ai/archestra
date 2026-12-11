import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import {
  openPlainJson,
  openPlainText,
  sealPlainJson,
} from "@/openappa/plaintext-envelope";
import {
  type InlineSpawnReturnFields,
  InlineSpawnReturnFieldsSchema,
} from "@/types/openappa-inline-spawn-return";
import {
  type RuntimeLaunchOutcome,
  RuntimeLaunchOutcomeSchema,
} from "@/types/openappa-runtime-launch";
import type { OpenAppaSession } from "@/types/openappa-session";

const operations = schema.openappaOperationsTable;
const sessions = schema.openappaSessionsTable;
const unenforcedCalls = schema.openappaUnenforcedCallsTable;
const RUNTIME_LAUNCH_PREFIX = "runtime-launch:";
const INLINE_SPAWN_RETURN_PREFIX = "inline-spawn-return:";

export type AllowedSpawnAlias = {
  spawnCallId: string;
  name?: string;
  description?: string;
  launchText?: string;
};

class OpenAppaSpawnCorrelationModel {
  /** Durable single execution claim; the native released-call row is immutable. */
  static async claimRuntimeDispatch(params: {
    organizationId: string;
    callerId: string | undefined;
    sessionId: string;
    toolCallId: string;
    spawn: boolean;
  }): Promise<boolean> {
    const result = await db.execute<{ operation_id: string }>(sql`
      INSERT INTO ${operations} (organization_id, session_id, caller_id, root, operation_id, status, input, decision)
      SELECT released.organization_id, released.session_id, released.caller_id, released.root,
        ${`runtime-dispatch:${params.toolCallId}`}, 'complete',
        ${JSON.stringify({ event: "runtime_dispatch", tool_call_id: params.toolCallId })}::jsonb,
        '{"decision":"ack"}'::jsonb
      FROM ${operations} AS released
      WHERE released.organization_id = ${params.organizationId}
        AND released.session_id = ${params.sessionId}
        AND released.caller_id IS NOT DISTINCT FROM ${params.callerId ?? null}
        AND released.operation_id = ${`call:${params.toolCallId}`}
        AND released.status = 'complete'
        AND released.decision->>'decision' = 'allow_call'
        AND COALESCE(released.input->'semantic'->>'spawn', released.input->>'spawn', 'false') = ${String(params.spawn)}
      ON CONFLICT DO NOTHING
      RETURNING operation_id
    `);
    return result.rows.length === 1;
  }

  /**
   * Durable single execution claim for a runtime call the proxy signed while
   * enforcement was off. Nothing released it, so the record that the session
   * made the call stands in for the released-call row, checked in the same
   * statement that claims it.
   */
  static async claimObservedRuntimeDispatch(params: {
    organizationId: string;
    callerId: string | undefined;
    sessionId: string;
    toolCallId: string;
  }): Promise<boolean> {
    const result = await db.execute<{ operation_id: string }>(sql`
      INSERT INTO ${operations} (organization_id, session_id, caller_id, root, operation_id, status, input, decision)
      SELECT source.organization_id, source.session_id, source.caller_id, source.root,
        ${`runtime-dispatch:${params.toolCallId}`}, 'complete',
        ${JSON.stringify({ event: "runtime_dispatch", tool_call_id: params.toolCallId, observed: true })}::jsonb,
        '{"decision":"ack"}'::jsonb
      FROM ${sessions} AS source
      -- A call record has no caller of its own: its session id is the
      -- caller-scoped one, so matching this caller's session row scopes it.
      JOIN ${unenforcedCalls} AS made
        ON made.organization_id = source.organization_id
        AND made.session_id = source.session_id
      WHERE source.organization_id = ${params.organizationId}
        AND source.session_id = ${params.sessionId}
        AND source.caller_id IS NOT DISTINCT FROM ${params.callerId ?? null}
        AND made.tool_call_id = ${params.toolCallId}
        AND made.reason = 'made'
      ON CONFLICT DO NOTHING
      RETURNING operation_id
    `);
    return result.rows.length === 1;
  }

  static async releasedCalls(params: {
    organizationId: string;
    callerId: string | undefined;
    sessionId: string;
    toolCallIds: string[];
  }): Promise<
    Map<
      string,
      {
        spawn: boolean;
        tool: string;
        defersReturn: boolean;
        noReturn: boolean;
      }
    >
  > {
    if (params.toolCallIds.length === 0) return new Map();
    const rows = await db
      .select({
        operationId: operations.operationId,
        input: operations.input,
        decision: operations.decision,
      })
      .from(operations)
      .where(
        and(
          eq(operations.organizationId, params.organizationId),
          eq(operations.sessionId, params.sessionId),
          params.callerId
            ? eq(operations.callerId, params.callerId)
            : isNull(operations.callerId),
          inArray(
            operations.operationId,
            params.toolCallIds.map((id) => `call:${id}`),
          ),
          eq(operations.status, "complete"),
        ),
      );
    const released = new Map<
      string,
      {
        spawn: boolean;
        tool: string;
        defersReturn: boolean;
        noReturn: boolean;
      }
    >();
    for (const row of rows) {
      const decision = openPlainJson(row.decision);
      if (!isRecord(decision) || decision.decision !== "allow_call") continue;
      const input = openPlainJson(row.input);
      const semantic =
        isRecord(input) && isRecord(input.semantic)
          ? input.semantic
          : undefined;
      const context =
        isRecord(input) && isRecord(input.context) ? input.context : undefined;
      const declares =
        semantic && isRecord(semantic.declares) ? semantic.declares : undefined;
      const tool =
        rawString(semantic?.tool) ??
        rawString(context?.tool) ??
        (isRecord(input) ? rawString(input.tool) : undefined) ??
        "";
      released.set(row.operationId.slice(5), {
        spawn: isSpawnInput(input),
        tool,
        defersReturn: booleanFlag(decision.defers_return),
        noReturn:
          decision.no_return !== undefined && decision.no_return !== null
            ? booleanFlag(decision.no_return)
            : booleanFlag(declares?.no_return),
      });
    }
    return released;
  }

  /**
   * Records, once, what the gateway did with a released runtime launch, under
   * the call's own id. The proxy reports this record to the model, not the
   * result the client sends back.
   */
  static async recordRuntimeLaunch(params: {
    organizationId: string;
    callerId: string | undefined;
    sessionId: string;
    toolCallId: string;
    outcome: RuntimeLaunchOutcome;
  }): Promise<void> {
    await db.execute(sql`
      INSERT INTO ${operations} (organization_id, session_id, caller_id, root, operation_id, status, input, decision)
      SELECT released.organization_id, released.session_id, released.caller_id, released.root,
        ${`${RUNTIME_LAUNCH_PREFIX}${params.toolCallId}`}, 'complete',
        ${JSON.stringify({ event: "runtime_launch", tool_call_id: params.toolCallId, outcome: params.outcome })}::jsonb,
        '{"decision":"ack"}'::jsonb
      FROM ${operations} AS released
      WHERE released.organization_id = ${params.organizationId}
        AND released.session_id = ${params.sessionId}
        AND released.caller_id IS NOT DISTINCT FROM ${params.callerId ?? null}
        AND released.operation_id = ${`call:${params.toolCallId}`}
        AND released.status = 'complete'
        AND released.decision->>'decision' = 'allow_call'
      ON CONFLICT DO NOTHING
    `);
  }

  /** The recorded outcome of each released runtime launch that has one. */
  static async runtimeLaunches(params: {
    organizationId: string;
    callerId: string | undefined;
    sessionId: string;
    toolCallIds: string[];
  }): Promise<Map<string, RuntimeLaunchOutcome>> {
    if (params.toolCallIds.length === 0) return new Map();
    const rows = await db
      .select({
        operationId: operations.operationId,
        outcome: sql<unknown>`${operations.input}->'outcome'`,
      })
      .from(operations)
      .where(
        and(
          eq(operations.organizationId, params.organizationId),
          eq(operations.sessionId, params.sessionId),
          params.callerId
            ? eq(operations.callerId, params.callerId)
            : isNull(operations.callerId),
          inArray(
            operations.operationId,
            params.toolCallIds.map((id) => `${RUNTIME_LAUNCH_PREFIX}${id}`),
          ),
          eq(operations.status, "complete"),
        ),
      );
    const launches = new Map<string, RuntimeLaunchOutcome>();
    for (const row of rows) {
      const outcome = RuntimeLaunchOutcomeSchema.safeParse(row.outcome);
      if (outcome.success) {
        launches.set(
          row.operationId.slice(RUNTIME_LAUNCH_PREFIX.length),
          outcome.data,
        );
      }
    }
    return launches;
  }

  /**
   * Records the exact inline `return_label`, `return_schema`, and `no_return`
   * arguments stripped from released native spawn calls so provider-bound
   * history can restore them verbatim on subsequent turns.
   */
  static async recordInlineSpawnReturns(params: {
    organizationId: string;
    callerId: string | undefined;
    sessionId: string;
    entries: ReadonlyArray<{
      toolCallId: string;
      fields: InlineSpawnReturnFields;
    }>;
  }): Promise<void> {
    const normalized = params.entries.flatMap((entry) => {
      const fields = definedInlineFields(entry.fields);
      return fields ? [{ toolCallId: entry.toolCallId, fields }] : [];
    });
    if (normalized.length === 0) return;

    const existingCalls = await db
      .select({
        operationId: operations.operationId,
        status: operations.status,
        decision: operations.decision,
      })
      .from(operations)
      .where(
        and(
          eq(operations.organizationId, params.organizationId),
          eq(operations.sessionId, params.sessionId),
          params.callerId
            ? eq(operations.callerId, params.callerId)
            : isNull(operations.callerId),
          inArray(
            operations.operationId,
            normalized.map((entry) => `call:${entry.toolCallId}`),
          ),
        ),
      );
    const verifiedAllowed = new Set<string>();
    const nonAllowed = new Set<string>();
    for (const row of existingCalls) {
      const toolCallId = row.operationId.slice("call:".length);
      const decision = openPlainJson(row.decision);
      if (
        row.status === "complete" &&
        isRecord(decision) &&
        decision.decision === "allow_call"
      ) {
        verifiedAllowed.add(toolCallId);
      } else {
        nonAllowed.add(toolCallId);
      }
    }

    for (const entry of normalized) {
      if (nonAllowed.has(entry.toolCallId)) continue;
      const sealedInput = sealPlainJson({
        event: "inline_spawn_return",
        tool_call_id: entry.toolCallId,
        fields: entry.fields,
      });
      const alreadyVerified = verifiedAllowed.has(entry.toolCallId);
      await db.execute(sql`
        WITH target AS (
          SELECT released.organization_id, released.session_id, released.caller_id, released.root
          FROM ${operations} AS released
          WHERE released.organization_id = ${params.organizationId}
            AND released.session_id = ${params.sessionId}
            AND released.caller_id IS NOT DISTINCT FROM ${params.callerId ?? null}
            AND released.operation_id = ${`call:${entry.toolCallId}`}
            AND released.status = 'complete'
            AND (${alreadyVerified} OR released.decision->>'decision' = 'allow_call')
          UNION ALL
          SELECT source.organization_id, source.session_id, source.caller_id, source.root
          FROM ${sessions} AS source
          WHERE source.organization_id = ${params.organizationId}
            AND source.session_id = ${params.sessionId}
            AND source.caller_id IS NOT DISTINCT FROM ${params.callerId ?? null}
            AND NOT EXISTS (
              SELECT 1 FROM ${operations} AS existing
              WHERE existing.organization_id = source.organization_id
                AND existing.session_id = source.session_id
                AND existing.caller_id IS NOT DISTINCT FROM source.caller_id
                AND existing.operation_id = ${`call:${entry.toolCallId}`}
            )
          LIMIT 1
        )
        INSERT INTO ${operations} (organization_id, session_id, caller_id, root, operation_id, status, input, decision)
        SELECT organization_id, session_id, caller_id, root,
          ${`${INLINE_SPAWN_RETURN_PREFIX}${entry.toolCallId}`}, 'complete',
          ${JSON.stringify(sealedInput)}::jsonb,
          '{"decision":"ack"}'::jsonb
        FROM target
        ON CONFLICT DO NOTHING
      `);
    }
  }

  /**
   * Loads the inline return-contract fields consumed from released spawn calls
   * in this session, preferring the verbatim `inline-spawn-return:<id>` record
   * and falling back to non-default `semantic.declares` on `call:<id>`.
   */
  static async inlineSpawnReturns(params: {
    organizationId: string;
    callerId: string | undefined;
    sessionId: string;
    toolCallIds: readonly string[];
  }): Promise<Map<string, InlineSpawnReturnFields>> {
    const uniqueIds = [...new Set(params.toolCallIds)];
    if (uniqueIds.length === 0) return new Map();
    const rows = await db
      .select({
        operationId: operations.operationId,
        input: operations.input,
        decision: operations.decision,
      })
      .from(operations)
      .where(
        and(
          eq(operations.organizationId, params.organizationId),
          eq(operations.sessionId, params.sessionId),
          params.callerId
            ? eq(operations.callerId, params.callerId)
            : isNull(operations.callerId),
          inArray(
            operations.operationId,
            uniqueIds.flatMap((id) => [
              `${INLINE_SPAWN_RETURN_PREFIX}${id}`,
              `call:${id}`,
            ]),
          ),
          eq(operations.status, "complete"),
        ),
      );
    const verbatim = new Map<string, InlineSpawnReturnFields>();
    const fallback = new Map<string, InlineSpawnReturnFields>();
    for (const row of rows) {
      const input = openPlainJson(row.input);
      if (row.operationId.startsWith(INLINE_SPAWN_RETURN_PREFIX)) {
        const rawFields = isRecord(input) ? input.fields : undefined;
        const normalized =
          typeof rawFields === "string" ? parseJson(rawFields) : rawFields;
        const parsed = InlineSpawnReturnFieldsSchema.safeParse(normalized);
        const fields = parsed.success
          ? definedInlineFields(parsed.data)
          : undefined;
        if (fields) {
          verbatim.set(
            row.operationId.slice(INLINE_SPAWN_RETURN_PREFIX.length),
            fields,
          );
        }
        continue;
      }
      const decision = openPlainJson(row.decision);
      if (
        row.operationId.startsWith("call:") &&
        isRecord(decision) &&
        decision.decision === "allow_call" &&
        isSpawnInput(input)
      ) {
        const semantic =
          isRecord(input) && isRecord(input.semantic)
            ? input.semantic
            : undefined;
        const rawDeclares =
          semantic && "declares" in semantic
            ? semantic.declares
            : isRecord(input)
              ? input.declares
              : undefined;
        const fields = inlineFieldsFromDeclares(rawDeclares);
        if (fields) {
          fallback.set(row.operationId.slice("call:".length), fields);
        }
      }
    }
    const result = new Map<string, InlineSpawnReturnFields>(fallback);
    for (const [callId, fields] of verbatim) {
      result.set(callId, fields);
    }
    return result;
  }

  /**
   * Recovers only the signed spawn binding stored with a child's own event.
   * A parent's sole open call could belong to a different async child.
   */
  static async soleOpenSpawn(params: {
    organizationId: string;
    callerId: string | undefined;
    parentSessionId: string;
    childSessionId: string;
  }): Promise<string | null> {
    const callerScope = params.callerId
      ? eq(sessions.callerId, params.callerId)
      : isNull(sessions.callerId);
    const [binding] = await db
      .select({ actor: sessions.actor })
      .from(sessions)
      .where(
        and(
          eq(sessions.organizationId, params.organizationId),
          eq(sessions.sessionId, params.childSessionId),
          eq(sessions.parentId, params.parentSessionId),
          callerScope,
        ),
      )
      .limit(1);
    if (!binding) return null;
    const storedCallId = sql<string>`COALESCE(${operations.input}->'semantic'->>'spawn_call_id', ${operations.input}->>'spawn_call_id')`;
    const rows = await db
      .selectDistinct({ toolCallId: storedCallId })
      .from(operations)
      .where(
        and(
          eq(operations.organizationId, params.organizationId),
          eq(operations.sessionId, params.childSessionId),
          eq(operations.status, "complete"),
          params.callerId
            ? eq(operations.callerId, params.callerId)
            : isNull(operations.callerId),
          sql`COALESCE(${operations.input}->'semantic'->>'event', ${operations.input}->>'event') IN ('session_start', 'prompt', 'tool_call')`,
          sql`${storedCallId} IS NOT NULL`,
        ),
      )
      .limit(2);
    if (rows.length !== 1) return null;

    const allowed = await OpenAppaSpawnCorrelationModel.allowedSpawn({
      organizationId: params.organizationId,
      callerId: params.callerId,
      parentSessionId: params.parentSessionId,
      spawnCallId: rows[0].toolCallId,
    });
    return allowed ? rows[0].toolCallId : null;
  }

  /**
   * Which of `childSessionIds`, the children a parent started, each of
   * `spawnCallIds` started, by the signed spawn binding each child's own
   * events store. One query, on the operations key.
   */
  static async childrenOfSpawns(params: {
    organizationId: string;
    callerId: string | undefined;
    childSessionIds: readonly string[];
    spawnCallIds: readonly string[];
  }): Promise<Array<{ spawnCallId: string; childSessionId: string }>> {
    if (params.childSessionIds.length === 0 || params.spawnCallIds.length === 0)
      return [];
    const storedCallId = sql<string>`COALESCE(${operations.input}->'semantic'->>'spawn_call_id', ${operations.input}->>'spawn_call_id')`;
    return db
      .selectDistinct({
        spawnCallId: storedCallId,
        childSessionId: operations.sessionId,
      })
      .from(operations)
      .where(
        and(
          eq(operations.organizationId, params.organizationId),
          inArray(operations.sessionId, [...params.childSessionIds]),
          eq(operations.status, "complete"),
          params.callerId
            ? eq(operations.callerId, params.callerId)
            : isNull(operations.callerId),
          sql`COALESCE(${operations.input}->'semantic'->>'event', ${operations.input}->>'event') IN ('session_start', 'prompt', 'tool_call', 'child_end')`,
          inArray(storedCallId, [...params.spawnCallIds]),
        ),
      );
  }

  /**
   * Names a parent is on record for giving the agents it was allowed to
   * start. Request history can drop these after compaction; the spawn
   * operation's semantic arguments do not.
   */
  static async allowedSpawnAliases(params: {
    organizationId: string;
    callerId: string | undefined;
    parentSessionId: string;
  }): Promise<AllowedSpawnAlias[]> {
    const results = schema.openappaProcessedResultsTable;
    const rows = await db
      .select({
        operationId: operations.operationId,
        input: operations.input,
        decision: operations.decision,
        launchText: results.approvedOutput,
      })
      .from(operations)
      .leftJoin(
        results,
        and(
          eq(results.organizationId, operations.organizationId),
          eq(results.sessionId, operations.sessionId),
          eq(results.status, "complete"),
          eq(
            results.toolCallId,
            sql`substring(${operations.operationId} from 6)`,
          ),
          params.callerId
            ? eq(results.callerId, params.callerId)
            : isNull(results.callerId),
        ),
      )
      .where(
        and(
          eq(operations.organizationId, params.organizationId),
          eq(operations.sessionId, params.parentSessionId),
          eq(operations.status, "complete"),
          params.callerId
            ? eq(operations.callerId, params.callerId)
            : isNull(operations.callerId),
          sql`${operations.operationId} LIKE 'call:%'`,
        ),
      );
    return rows.flatMap((row) => {
      const decision = openPlainJson(row.decision);
      if (!isRecord(decision) || decision.decision !== "allow_call") return [];
      const input = openPlainJson(row.input);
      if (!isSpawnInput(input)) return [];
      const alias = aliasFromArguments(extractAllowedArguments(input));
      const launchText = openPlainText(row.launchText);
      if (!alias.name && !alias.description && !launchText) return [];
      return [
        {
          spawnCallId: row.operationId.slice("call:".length),
          ...(alias.name ? { name: alias.name } : {}),
          ...(alias.description ? { description: alias.description } : {}),
          ...(launchText ? { launchText } : {}),
        },
      ];
    });
  }

  /**
   * Whether `session` is a child its parent started with `run_in_background`,
   * by the signed spawn binding the child's own events store and the
   * arguments the runtime allowed that spawn with. No client renders a review
   * for such a child: Claude Code offers it no question tool, and nobody
   * watches its MCP prompts.
   */
  static async isBackgroundChild(session: OpenAppaSession): Promise<boolean> {
    if (!session.parent_id) return false;
    const scope = {
      organizationId: session.organization_id,
      callerId: session.caller_id,
      parentSessionId: session.parent_id,
    };
    const spawnCallId = await OpenAppaSpawnCorrelationModel.soleOpenSpawn({
      ...scope,
      childSessionId: session.session_id,
    });
    if (!spawnCallId) return false;
    const [spawn] = await db
      .select({ arguments: allowedArguments })
      .from(operations)
      .where(allowedSpawnCall({ ...scope, spawnCallId }))
      .limit(1);
    return argumentRecord(spawn?.arguments)?.run_in_background === true;
  }

  /** Whether the runtime allowed `spawnCallId` as a spawn in the parent session. */
  static async allowedSpawn(params: {
    organizationId: string;
    callerId: string | undefined;
    parentSessionId: string;
    spawnCallId: string;
  }): Promise<boolean> {
    const [spawn] = await db
      .select({ operationId: operations.operationId })
      .from(operations)
      .where(allowedSpawnCall(params))
      .limit(1);
    return spawn !== undefined;
  }
}

const allowedArguments = sql<unknown>`COALESCE(${operations.input}->'semantic'->'arguments', ${operations.input}->'context'->'arguments', ${operations.input}->'arguments')`;

function allowedSpawnCall(params: {
  organizationId: string;
  callerId: string | undefined;
  parentSessionId: string;
  spawnCallId: string;
}) {
  return and(
    eq(operations.organizationId, params.organizationId),
    eq(operations.sessionId, params.parentSessionId),
    eq(operations.operationId, `call:${params.spawnCallId}`),
    eq(operations.status, "complete"),
    params.callerId
      ? eq(operations.callerId, params.callerId)
      : isNull(operations.callerId),
    sql`COALESCE(${operations.input}->'semantic'->>'spawn', ${operations.input}->>'spawn') = 'true'`,
    sql`${operations.decision}->>'decision' = 'allow_call'`,
  );
}

function argumentRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "string"
    ? parseJson(value)
    : isRecord(value)
      ? value
      : undefined;
}

function aliasFromArguments(value: unknown): {
  name?: string;
  description?: string;
} {
  const record = argumentRecord(value);
  if (!record) return {};
  // Codex names the agent it starts `task_name`.
  const name = stringField(record.name) ?? stringField(record.task_name);
  const description = stringField(record.description);
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
  };
}

function parseJson(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function booleanFlag(value: unknown): boolean {
  return value === true || value === "true";
}

function isSpawnInput(input: unknown): boolean {
  if (!isRecord(input)) return false;
  const semantic = isRecord(input.semantic) ? input.semantic : undefined;
  const raw = semantic && "spawn" in semantic ? semantic.spawn : input.spawn;
  return booleanFlag(raw);
}

function extractAllowedArguments(input: unknown): unknown {
  if (!isRecord(input)) return undefined;
  if (isRecord(input.semantic) && "arguments" in input.semantic) {
    return input.semantic.arguments;
  }
  if (isRecord(input.context) && "arguments" in input.context) {
    return input.context.arguments;
  }
  return input.arguments;
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function definedInlineFields(
  fields: InlineSpawnReturnFields,
): InlineSpawnReturnFields | undefined {
  const next: InlineSpawnReturnFields = {};
  let hasAny = false;
  if (
    Object.hasOwn(fields, "return_mode") &&
    fields.return_mode !== undefined
  ) {
    next.return_mode = fields.return_mode;
    hasAny = true;
  }
  if (
    Object.hasOwn(fields, "return_label") &&
    fields.return_label !== undefined
  ) {
    next.return_label = fields.return_label;
    hasAny = true;
  }
  if (
    Object.hasOwn(fields, "return_schema") &&
    fields.return_schema !== undefined
  ) {
    next.return_schema = fields.return_schema;
    hasAny = true;
  }
  if (Object.hasOwn(fields, "no_return") && fields.no_return !== undefined) {
    next.no_return = fields.no_return;
    hasAny = true;
  }
  return hasAny ? next : undefined;
}

function inlineFieldsFromDeclares(
  rawDeclares: unknown,
): InlineSpawnReturnFields | undefined {
  const declares =
    typeof rawDeclares === "string"
      ? parseJson(rawDeclares)
      : isRecord(rawDeclares)
        ? rawDeclares
        : undefined;
  if (!declares) return undefined;
  if (declares.no_return === true) {
    return { no_return: true };
  }
  const labelRecord = isRecord(declares.label) ? declares.label : undefined;
  const trust = stringField(labelRecord?.trust);
  const audience = Array.isArray(labelRecord?.audience)
    ? labelRecord.audience.filter(
        (item): item is string =>
          typeof item === "string" && item.trim().length > 0,
      )
    : undefined;
  const nonEmptyLabel =
    trust !== undefined || (audience !== undefined && audience.length > 0)
      ? {
          ...(trust !== undefined ? { trust } : {}),
          ...(audience !== undefined && audience.length > 0
            ? { audience }
            : {}),
        }
      : undefined;
  const returnSchema = isRecord(declares.return_schema)
    ? declares.return_schema
    : undefined;
  if (!nonEmptyLabel && !returnSchema) return undefined;
  return {
    ...(nonEmptyLabel ? { return_label: nonEmptyLabel } : {}),
    ...(returnSchema ? { return_schema: returnSchema } : {}),
  };
}

export default OpenAppaSpawnCorrelationModel;
