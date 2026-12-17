import { eq } from "drizzle-orm";
import db, { schema } from "@/database";

/**
 * The Miner's batches OpenRouter still has: one is noted when it is known to
 * be sent and forgotten once OpenRouter confirms its delete.
 */
class DreamerMinerBatchModel {
  static async record(params: {
    batchId: string;
    organizationId: string;
    runId: string;
    llmApiKeyId: string;
  }): Promise<void> {
    await db
      .insert(schema.dreamerMinerBatchesTable)
      .values(params)
      .onConflictDoNothing();
  }

  static async forget(batchId: string): Promise<void> {
    const table = schema.dreamerMinerBatchesTable;
    await db.delete(table).where(eq(table.batchId, batchId));
  }

  /** The organization's batches, each with its run's status and state. */
  static async findAll(organizationId: string) {
    const table = schema.dreamerMinerBatchesTable;
    const runs = schema.dreamerRunsTable;
    return db
      .select({
        batchId: table.batchId,
        llmApiKeyId: table.llmApiKeyId,
        createdAt: table.createdAt,
        runStatus: runs.status,
        runState: runs.state,
      })
      .from(table)
      .leftJoin(runs, eq(runs.id, table.runId))
      .where(eq(table.organizationId, organizationId));
  }
}

export default DreamerMinerBatchModel;
