import { and, desc, eq, sql } from "drizzle-orm";
import db, { schema, withDbTransaction } from "@/database";

/** Runs are the organization's: anyone who reads dreamer sees them all. */
class DreamerRunModel {
  /**
   * A new queued run, numbered after the organization's last run. A lock per
   * organization keeps two runs started at once from taking the same number.
   */
  static async create(params: {
    organizationId: string;
    startedByUserId: string | null;
    pipelineVersion: string;
  }): Promise<{ id: string; seq: number }> {
    return withDbTransaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`dreamer_runs:${params.organizationId}`}, 0))`,
      );
      const table = schema.dreamerRunsTable;
      const [last] = await tx
        .select({ seq: sql<number>`coalesce(max(${table.seq}), 0)` })
        .from(table)
        .where(eq(table.organizationId, params.organizationId));
      const [run] = await tx
        .insert(table)
        .values({ ...params, seq: Number(last?.seq ?? 0) + 1 })
        .returning({ id: table.id, seq: table.seq });
      return run;
    });
  }

  /** The organization's runs, the newest first. */
  static async findAll(params: { organizationId: string }) {
    return db
      .select(runColumns)
      .from(schema.dreamerRunsTable)
      .leftJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.dreamerRunsTable.startedByUserId),
      )
      .where(eq(schema.dreamerRunsTable.organizationId, params.organizationId))
      .orderBy(desc(schema.dreamerRunsTable.seq));
  }

  static async findById(params: { organizationId: string; id: string }) {
    const [run] = await db
      .select(runColumns)
      .from(schema.dreamerRunsTable)
      .leftJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.dreamerRunsTable.startedByUserId),
      )
      .where(
        and(
          eq(schema.dreamerRunsTable.id, params.id),
          eq(schema.dreamerRunsTable.organizationId, params.organizationId),
        ),
      )
      .limit(1);
    return run ?? null;
  }
}

export default DreamerRunModel;

// === internal ===

/** Everything but the job's own state, which is the job's alone. */
const runColumns = {
  id: schema.dreamerRunsTable.id,
  seq: schema.dreamerRunsTable.seq,
  status: schema.dreamerRunsTable.status,
  pipelineVersion: schema.dreamerRunsTable.pipelineVersion,
  error: schema.dreamerRunsTable.error,
  startedByUserId: schema.dreamerRunsTable.startedByUserId,
  startedByName: schema.usersTable.name,
  startedAt: schema.dreamerRunsTable.startedAt,
  finishedAt: schema.dreamerRunsTable.finishedAt,
};
