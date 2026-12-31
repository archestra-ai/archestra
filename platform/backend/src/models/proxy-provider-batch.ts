import { and, asc, desc, eq, gt, inArray, lt, lte, or, sql } from "drizzle-orm";
import db, { schema, type Transaction } from "@/database";
import type {
  InsertProxyProviderBatch,
  ProxyBatchState,
  ProxyProviderBatch,
} from "@/types/proxy-provider-batch";

export interface ProxyBatchScope {
  organizationId: string;
  principalKind: string;
  principalId: string;
  provider: string;
  accountBinding: string;
}

/** A row left in `creating` this long was interrupted between charge and confirmation. */
const CREATING_STALE_MS = 10 * 60 * 1000;

class ProxyProviderBatchModel {
  static async create(
    values: InsertProxyProviderBatch,
    tx: Transaction | typeof db = db,
  ): Promise<ProxyProviderBatch> {
    const [row] = await tx
      .insert(schema.proxyProviderBatchesTable)
      .values(values)
      .returning();
    return row;
  }

  static async findById(id: string): Promise<ProxyProviderBatch | null> {
    const [row] = await db
      .select()
      .from(schema.proxyProviderBatchesTable)
      .where(eq(schema.proxyProviderBatchesTable.id, id));
    return row ?? null;
  }

  /** A batch the caller created and the provider confirmed. */
  static async findOwned(
    id: string,
    scope: ProxyBatchScope,
  ): Promise<ProxyProviderBatch | null> {
    const [row] = await db
      .select()
      .from(schema.proxyProviderBatchesTable)
      .where(
        and(
          eq(schema.proxyProviderBatchesTable.id, id),
          owned(scope),
          visible(),
        ),
      );
    return row ?? null;
  }

  /** The caller's batch with this provider id, for APIs whose ids are the provider's. */
  static async findOwnedByUpstreamId(
    upstreamBatchId: string,
    scope: ProxyBatchScope,
  ): Promise<ProxyProviderBatch | null> {
    const [row] = await db
      .select()
      .from(schema.proxyProviderBatchesTable)
      .where(
        and(
          eq(schema.proxyProviderBatchesTable.upstreamBatchId, upstreamBatchId),
          owned(scope),
          visible(),
        ),
      );
    return row ?? null;
  }

  static async listOwned(
    scope: ProxyBatchScope,
    options: {
      limit: number;
      after?: string;
      order: "asc" | "desc";
      /** Only batches of this provider API. */
      api?: string;
    },
  ): Promise<ProxyProviderBatch[]> {
    const table = schema.proxyProviderBatchesTable;
    const cursor = options.after
      ? await ProxyProviderBatchModel.findOwned(options.after, scope)
      : null;
    if (options.after && !cursor) return [];
    const compare = options.order === "asc" ? gt : lt;
    return db
      .select()
      .from(table)
      .where(
        and(
          owned(scope),
          visible(),
          options.api ? eq(table.api, options.api) : undefined,
          cursor
            ? or(
                compare(table.createdAt, cursor.createdAt),
                and(
                  eq(table.createdAt, cursor.createdAt),
                  compare(table.id, cursor.id),
                ),
              )
            : undefined,
        ),
      )
      .orderBy(
        options.order === "asc" ? asc(table.createdAt) : desc(table.createdAt),
        options.order === "asc" ? asc(table.id) : desc(table.id),
      )
      .limit(options.limit);
  }

  /** The provider confirmed the batch: it can now be polled and fetched. */
  static async markSubmitted(params: {
    id: string;
    upstreamBatchId: string;
    metadata: Record<string, unknown>;
  }): Promise<ProxyProviderBatch> {
    const [row] = await db
      .update(schema.proxyProviderBatchesTable)
      .set({
        state: "submitted",
        upstreamBatchId: params.upstreamBatchId,
        metadata: params.metadata,
        nextPollAt: sql`now() + interval '1 minute'`,
      })
      .where(
        and(
          eq(schema.proxyProviderBatchesTable.id, params.id),
          eq(schema.proxyProviderBatchesTable.state, "creating"),
        ),
      )
      .returning();
    if (!row) throw new Error("Batch is no longer awaiting confirmation");
    return row;
  }

  static async delete(id: string, tx: Transaction | typeof db = db) {
    await tx
      .delete(schema.proxyProviderBatchesTable)
      .where(eq(schema.proxyProviderBatchesTable.id, id));
  }

  /** Batches whose next settlement step is due, oldest first. */
  static async findDue(limit: number): Promise<ProxyProviderBatch[]> {
    const table = schema.proxyProviderBatchesTable;
    return db
      .select()
      .from(table)
      .where(
        or(
          and(eq(table.state, "submitted"), lte(table.nextPollAt, sql`now()`)),
          and(
            eq(table.state, "creating"),
            lt(
              table.createdAt,
              sql`now() - make_interval(secs => ${CREATING_STALE_MS / 1000})`,
            ),
          ),
        ),
      )
      .orderBy(asc(table.nextPollAt), asc(table.createdAt))
      .limit(limit);
  }

  static async scheduleNextPoll(params: {
    id: string;
    delaySeconds: number;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    await db
      .update(schema.proxyProviderBatchesTable)
      .set({
        nextPollAt: sql`now() + make_interval(secs => ${params.delaySeconds})`,
        ...(params.metadata ? { metadata: params.metadata } : {}),
      })
      .where(
        and(
          eq(schema.proxyProviderBatchesTable.id, params.id),
          eq(schema.proxyProviderBatchesTable.state, "submitted"),
        ),
      );
  }

  /** Count a failed settlement step and say how many there have been. */
  static async recordSettlementError(params: {
    id: string;
    reason: string;
    delaySeconds: number;
  }): Promise<number> {
    const [row] = await db
      .update(schema.proxyProviderBatchesTable)
      .set({
        settlementAttempts: sql`${schema.proxyProviderBatchesTable.settlementAttempts} + 1`,
        failureReason: params.reason,
        nextPollAt: sql`now() + make_interval(secs => ${params.delaySeconds})`,
      })
      .where(eq(schema.proxyProviderBatchesTable.id, params.id))
      .returning({
        attempts: schema.proxyProviderBatchesTable.settlementAttempts,
      });
    return row?.attempts ?? 0;
  }

  /**
   * Move a batch to a final state. Returns false when another worker already
   * did, so the caller's once-only work in the same transaction is skipped.
   */
  static async finish(params: {
    id: string;
    from: ProxyBatchState[];
    state: "settled" | "settlement_failed";
    failureReason?: string | null;
    tx?: Transaction;
  }): Promise<boolean> {
    const rows = await (params.tx ?? db)
      .update(schema.proxyProviderBatchesTable)
      .set({
        state: params.state,
        failureReason: params.failureReason ?? null,
        nextPollAt: null,
        settledAt: sql`now()`,
      })
      .where(
        and(
          eq(schema.proxyProviderBatchesTable.id, params.id),
          inArray(schema.proxyProviderBatchesTable.state, params.from),
        ),
      )
      .returning({ id: schema.proxyProviderBatchesTable.id });
    return rows.length > 0;
  }
}

export default ProxyProviderBatchModel;

/** Clients never see a batch the provider did not confirm. */
function visible() {
  return sql`${schema.proxyProviderBatchesTable.state} <> 'creating'`;
}

function owned(scope: ProxyBatchScope) {
  const table = schema.proxyProviderBatchesTable;
  return and(
    eq(table.organizationId, scope.organizationId),
    eq(table.principalKind, scope.principalKind),
    eq(table.principalId, scope.principalId),
    eq(table.provider, scope.provider),
    eq(table.accountBinding, scope.accountBinding),
  );
}
