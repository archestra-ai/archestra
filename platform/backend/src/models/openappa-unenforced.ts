import { and, eq, inArray, lt, ne, notInArray, or, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import {
  EXEMPT_CALL_REASONS,
  type ExemptCallReason,
  type UnenforcedSessionReason,
} from "@/types/openappa-unenforced";

const sessions = schema.openappaUnenforcedSessionsTable;
const calls = schema.openappaUnenforcedCallsTable;

/**
 * The parts of sessions that ran while Guardrails enforcement was off. The
 * proxy records them while enforcement is off, and OpenAPPA ignores them after
 * it turns on. An observation never changes, so a second write of it does
 * nothing. Rows an earlier release wrote with another reason exempt nothing:
 * no read returns them, and an observation overwrites them.
 */
class OpenAppaUnenforcedModel {
  static async recordSession(params: {
    organizationId: string;
    sessionId: string;
    parentId: string | undefined;
  }): Promise<void> {
    await db
      .insert(sessions)
      .values({
        organizationId: params.organizationId,
        sessionId: params.sessionId,
        parentId: params.parentId ?? null,
        reason: "enforcement_off",
      })
      .onConflictDoUpdate({
        target: [sessions.organizationId, sessions.sessionId],
        set: {
          parentId: params.parentId ?? null,
          reason: "enforcement_off",
          createdAt: sql`now()`,
        },
        setWhere: ne(sessions.reason, "enforcement_off"),
      });
  }

  /**
   * The recorded children of a root, at any depth, whose own client-native
   * id is `nativeId`.
   */
  static async findFamilyMembers(params: {
    organizationId: string;
    rootSessionId: string;
    nativeId: string;
  }): Promise<
    Array<{
      sessionId: string;
      parentId: string | null;
      reason: UnenforcedSessionReason;
    }>
  > {
    // A child's own id is all of its id after its parent's and a colon.
    return db
      .select({
        sessionId: sessions.sessionId,
        parentId: sessions.parentId,
        reason: sessions.reason,
      })
      .from(sessions)
      .where(
        and(
          eq(sessions.organizationId, params.organizationId),
          eq(sessions.reason, "enforcement_off"),
          sql`starts_with(${sessions.sessionId}, ${`${params.rootSessionId}:`})`,
          sql`${sessions.sessionId} = ${sessions.parentId} || ${`:${params.nativeId}`}`,
        ),
      )
      .limit(2);
  }

  /** The sessions among `sessionIds` that OpenAPPA leaves alone. */
  static async findSessions(params: {
    organizationId: string;
    sessionIds: readonly string[];
  }): Promise<
    Array<{
      sessionId: string;
      parentId: string | null;
      reason: UnenforcedSessionReason;
    }>
  > {
    if (params.sessionIds.length === 0) return [];
    return db
      .select({
        sessionId: sessions.sessionId,
        parentId: sessions.parentId,
        reason: sessions.reason,
      })
      .from(sessions)
      .where(
        and(
          eq(sessions.organizationId, params.organizationId),
          eq(sessions.reason, "enforcement_off"),
          inArray(sessions.sessionId, [...new Set(params.sessionIds)]),
        ),
      );
  }

  /**
   * Returns the ids it recorded now. An id observed before is left as it is;
   * a row an earlier release wrote for it with another reason is replaced.
   */
  static async recordCalls(params: {
    organizationId: string;
    sessionId: string;
    toolCallIds: readonly string[];
    reason: ExemptCallReason;
    childNativeId?: string;
  }): Promise<string[]> {
    if (params.toolCallIds.length === 0) return [];
    const inserted = await db
      .insert(calls)
      .values(
        // One order for every writer, so concurrent batches never lock each
        // other's rows in turn.
        [...new Set(params.toolCallIds)].sort().map((toolCallId) => ({
          organizationId: params.organizationId,
          sessionId: params.sessionId,
          toolCallId,
          reason: params.reason,
          childNativeId: params.childNativeId ?? null,
        })),
      )
      .onConflictDoUpdate({
        target: [calls.organizationId, calls.sessionId, calls.toolCallId],
        set: {
          reason: params.reason,
          childNativeId: params.childNativeId ?? null,
          createdAt: sql`now()`,
        },
        setWhere: notInArray(calls.reason, [...EXEMPT_CALL_REASONS]),
      })
      .returning({ toolCallId: calls.toolCallId });
    return inserted.map((row) => row.toolCallId);
  }

  /**
   * Deletes the records written before `before`, `batchSize` rows per
   * statement so that no single delete holds locks for long, and says how
   * many went. One sweep deletes at most `maxBatches` batches per table; the
   * next sweep takes the rest.
   */
  static async deleteOlderThan(
    before: Date,
    batchSize = 1000,
    maxBatches = 100,
  ): Promise<{ sessions: number; calls: number }> {
    const limits = { before, batchSize, maxBatches };
    return {
      sessions: await deleteInBatches(sessions, limits),
      calls: await deleteInBatches(calls, limits),
    };
  }

  /** Whether the session made any call while enforcement was off. */
  static async hasCalls(params: {
    organizationId: string;
    sessionId: string;
  }): Promise<boolean> {
    const rows = await db
      .select({ toolCallId: calls.toolCallId })
      .from(calls)
      .where(
        and(
          eq(calls.organizationId, params.organizationId),
          eq(calls.sessionId, params.sessionId),
          inArray(calls.reason, EXEMPT_CALL_REASONS),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  /**
   * The records of `sessionIds` that name one of `toolCallIds` or
   * `childNativeIds`. The ids come from one request, so the lists are no
   * longer than its tool results.
   */
  static async findCalls(params: {
    organizationId: string;
    sessionIds: readonly string[];
    toolCallIds: readonly string[];
    childNativeIds?: readonly string[];
  }): Promise<
    Array<{
      toolCallId: string;
      reason: ExemptCallReason;
      childNativeId: string | null;
    }>
  > {
    const toolCallIds = [...new Set(params.toolCallIds)];
    const childNativeIds = [...new Set(params.childNativeIds ?? [])];
    if (
      params.sessionIds.length === 0 ||
      (toolCallIds.length === 0 && childNativeIds.length === 0)
    )
      return [];
    return db
      .select({
        toolCallId: calls.toolCallId,
        reason: calls.reason,
        childNativeId: calls.childNativeId,
      })
      .from(calls)
      .where(
        and(
          eq(calls.organizationId, params.organizationId),
          inArray(calls.sessionId, [...params.sessionIds]),
          inArray(calls.reason, EXEMPT_CALL_REASONS),
          // An empty list matches nothing: `inArray` turns it into `false`.
          or(
            inArray(calls.toolCallId, toolCallIds),
            inArray(calls.childNativeId, childNativeIds),
          ),
        ),
      );
  }
}

/**
 * The tables have composite keys, so a batch names its rows by `ctid`. The
 * select is a subquery of the delete, so a row cannot move between the two;
 * keep them one statement.
 */
async function deleteInBatches(
  table: typeof sessions | typeof calls,
  params: { before: Date; batchSize: number; maxBatches: number },
): Promise<number> {
  const { before, batchSize, maxBatches } = params;
  let total = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const expired = db
      .select({ ctid: sql`ctid` })
      .from(table)
      .where(lt(table.createdAt, before))
      .limit(batchSize);
    const removed = await db
      .delete(table)
      .where(inArray(sql`ctid`, expired))
      .returning({ ctid: sql`ctid` });
    total += removed.length;
    if (removed.length < batchSize) break;
  }
  return total;
}

export default OpenAppaUnenforcedModel;
