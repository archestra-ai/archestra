import { and, desc, eq } from "drizzle-orm";
import db, { schema } from "@/database";

/** Runs are the organization's: anyone who reads dreamer sees them all. */
class DreamerRunModel {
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
      .orderBy(
        desc(schema.dreamerRunsTable.startedAt),
        desc(schema.dreamerRunsTable.id),
      );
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
  status: schema.dreamerRunsTable.status,
  pipelineVersion: schema.dreamerRunsTable.pipelineVersion,
  error: schema.dreamerRunsTable.error,
  startedByUserId: schema.dreamerRunsTable.startedByUserId,
  startedByName: schema.usersTable.name,
  startedAt: schema.dreamerRunsTable.startedAt,
  finishedAt: schema.dreamerRunsTable.finishedAt,
};
