import { and, asc, count, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import type { DreamerRecordInput } from "@/types/dreamer";
import { type DreamerViewer, dreamerVisibility } from "./dreamer-visibility";

class DreamerRecordModel {
  /**
   * Store the caller's records. A session sent before replaces its record,
   * so one session keeps one row; counts tell new sessions from resent ones.
   */
  static async upsertMany(params: {
    organizationId: string;
    userId: string;
    records: DreamerRecordInput[];
  }): Promise<{ created: number; updated: number }> {
    if (params.records.length === 0) return { created: 0, updated: 0 };
    const table = schema.dreamerRecordsTable;
    const rows = await db
      .insert(table)
      .values(
        params.records.map((record) => ({
          ...record,
          organizationId: params.organizationId,
          userId: params.userId,
        })),
      )
      .onConflictDoUpdate({
        target: [table.organizationId, table.userId, table.sessionId],
        set: {
          repo: sql`excluded.repo`,
          project: sql`excluded.project`,
          day: sql`excluded.day`,
          title: sql`excluded.title`,
          promptsReviewed: sql`excluded.prompts_reviewed`,
          minerVersion: sql`excluded.miner_version`,
          tasks: sql`excluded.tasks`,
          problems: sql`excluded.problems`,
          skipped: sql`excluded.skipped`,
          updatedAt: new Date(),
        },
      })
      // xmax is 0 only on a row this statement inserted.
      .returning({ inserted: sql<boolean>`(xmax = 0)` });
    const created = rows.filter((row) => row.inserted).length;
    return { created, updated: rows.length - created };
  }

  /** A page of the records the viewer may read, newest session day first. */
  static async findPage(params: {
    viewer: DreamerViewer;
    limit: number;
    offset: number;
  }) {
    const where = dreamerVisibility.record(params.viewer);
    const [rows, [{ total }]] = await Promise.all([
      db
        .select(summaryColumns)
        .from(schema.dreamerRecordsTable)
        .innerJoin(
          schema.usersTable,
          eq(schema.usersTable.id, schema.dreamerRecordsTable.userId),
        )
        .where(where)
        .orderBy(
          desc(schema.dreamerRecordsTable.day),
          desc(schema.dreamerRecordsTable.createdAt),
          desc(schema.dreamerRecordsTable.id),
        )
        .limit(params.limit)
        .offset(params.offset),
      db
        .select({ total: count() })
        .from(schema.dreamerRecordsTable)
        .where(where),
    ]);
    return { rows, total };
  }

  /** The record, with its tasks and problems, when the viewer may read it. */
  static async findById(params: { viewer: DreamerViewer; id: string }) {
    const [record] = await db
      .select(fullColumns)
      .from(schema.dreamerRecordsTable)
      .innerJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.dreamerRecordsTable.userId),
      )
      .where(
        and(
          eq(schema.dreamerRecordsTable.id, params.id),
          dreamerVisibility.record(params.viewer),
        ),
      )
      .limit(1);
    return record ?? null;
  }

  /**
   * The records among `ids` whose entries the viewer may see inside an item
   * of the given scope.
   */
  static async findEntrySources(params: {
    viewer: DreamerViewer;
    ids: string[];
    team: boolean;
  }) {
    if (params.ids.length === 0) return [];
    return db
      .select(fullColumns)
      .from(schema.dreamerRecordsTable)
      .innerJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.dreamerRecordsTable.userId),
      )
      .where(
        and(
          inArray(schema.dreamerRecordsTable.id, params.ids),
          eq(
            schema.dreamerRecordsTable.organizationId,
            params.viewer.organizationId,
          ),
          dreamerVisibility.entrySource(params.viewer, { team: params.team }),
        ),
      );
  }

  /**
   * Every reviewed record of the organization, for the dreamer job, which
   * reads them all. Skipped sessions have nothing in them.
   */
  static async findForJob(organizationId: string) {
    const table = schema.dreamerRecordsTable;
    return db
      .select({
        id: table.id,
        userId: table.userId,
        sessionId: table.sessionId,
        repo: table.repo,
        day: table.day,
        tasks: table.tasks,
        problems: table.problems,
      })
      .from(table)
      .where(
        and(eq(table.organizationId, organizationId), isNull(table.skipped)),
      )
      .orderBy(asc(table.day), asc(table.sessionId), asc(table.id));
  }
}

export default DreamerRecordModel;

// === internal ===

const summaryColumns = {
  id: schema.dreamerRecordsTable.id,
  userId: schema.dreamerRecordsTable.userId,
  userName: schema.usersTable.name,
  sessionId: schema.dreamerRecordsTable.sessionId,
  repo: schema.dreamerRecordsTable.repo,
  project: schema.dreamerRecordsTable.project,
  day: schema.dreamerRecordsTable.day,
  title: schema.dreamerRecordsTable.title,
  promptsReviewed: schema.dreamerRecordsTable.promptsReviewed,
  minerVersion: schema.dreamerRecordsTable.minerVersion,
  skipped: schema.dreamerRecordsTable.skipped,
  createdAt: schema.dreamerRecordsTable.createdAt,
  updatedAt: schema.dreamerRecordsTable.updatedAt,
};

const fullColumns = {
  ...summaryColumns,
  tasks: schema.dreamerRecordsTable.tasks,
  problems: schema.dreamerRecordsTable.problems,
};
