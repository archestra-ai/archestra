import { and, eq, isNotNull, isNull } from "drizzle-orm";
import db, { schema } from "@/database";

/**
 * The Miner's batches that may be at OpenRouter: one is noted before it is
 * sent, given its id once it is shown to be ours, and forgotten once
 * OpenRouter confirms its delete (or it was never sent).
 */
class NocturneMinerBatchModel {
  /**
   * Before the send. A slot noted again (its earlier note was never shown
   * as sent) is noted with what it sends now.
   */
  static async intend(params: {
    id: string;
    organizationId: string;
    runId: string;
    llmApiKeyId: string;
    account: string;
    models: string[];
    customIds: string[];
    sentAt: Date;
  }): Promise<void> {
    const table = schema.nocturneMinerBatchesTable;
    await db
      .insert(table)
      .values(params)
      .onConflictDoUpdate({
        target: table.id,
        set: {
          models: params.models,
          customIds: params.customIds,
          sentAt: params.sentAt,
        },
        setWhere: isNull(table.batchId),
      });
  }

  /** The batch is shown to be ours: from now on it may be deleted. */
  static async own(params: { id: string; batchId: string }): Promise<void> {
    const table = schema.nocturneMinerBatchesTable;
    await db
      .update(table)
      .set({ batchId: params.batchId })
      .where(eq(table.id, params.id));
  }

  static async forget(id: string): Promise<void> {
    const table = schema.nocturneMinerBatchesTable;
    await db.delete(table).where(eq(table.id, id));
  }

  /** The organization's batches, each with its run's status and state. */
  static async findAll(organizationId: string) {
    const table = schema.nocturneMinerBatchesTable;
    const runs = schema.nocturneRunsTable;
    return db
      .select({
        id: table.id,
        batchId: table.batchId,
        llmApiKeyId: table.llmApiKeyId,
        account: table.account,
        models: table.models,
        customIds: table.customIds,
        sentAt: table.sentAt,
        createdAt: table.createdAt,
        runStatus: runs.status,
        runState: runs.state,
      })
      .from(table)
      .leftJoin(runs, eq(runs.id, table.runId))
      .where(eq(table.organizationId, organizationId));
  }

  /** The organization's batches shown to be ours, by their slot. */
  static async findOwned(
    organizationId: string,
  ): Promise<Array<{ id: string; batchId: string }>> {
    const table = schema.nocturneMinerBatchesTable;
    const rows = await db
      .select({ id: table.id, batchId: table.batchId })
      .from(table)
      .where(
        and(eq(table.organizationId, organizationId), isNotNull(table.batchId)),
      );
    return rows.flatMap(({ id, batchId }) =>
      batchId ? [{ id, batchId }] : [],
    );
  }
}

export default NocturneMinerBatchModel;
