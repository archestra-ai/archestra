import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import {
  type DreamerOwnerFilter,
  type DreamerViewer,
  dreamerVisibility,
} from "./dreamer-visibility";

class DreamerRecordModel {
  /** A page of the records the viewer may read, newest session day first. */
  static async findPage(params: {
    viewer: DreamerViewer;
    limit: number;
    offset: number;
    owner?: DreamerOwnerFilter;
  }) {
    const where = and(
      dreamerVisibility.record(params.viewer),
      dreamerVisibility.recordOwner(params.viewer, params.owner),
    );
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

  /** The people with a record in the organization, by name. */
  static async findPeople(organizationId: string) {
    return db
      .selectDistinct({
        userId: schema.dreamerRecordsTable.userId,
        name: schema.usersTable.name,
      })
      .from(schema.dreamerRecordsTable)
      .innerJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.dreamerRecordsTable.userId),
      )
      .where(eq(schema.dreamerRecordsTable.organizationId, organizationId))
      .orderBy(asc(schema.usersTable.name));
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

  /** The piece of the person's own record; null when it is not theirs. */
  static async findOwnPieceKey(params: {
    organizationId: string;
    userId: string;
    id: string;
  }): Promise<string | null> {
    const records = schema.dreamerRecordsTable;
    const [record] = await db
      .select({ pieceKey: records.sessionId })
      .from(records)
      .where(
        and(
          eq(records.id, params.id),
          eq(records.organizationId, params.organizationId),
          eq(records.userId, params.userId),
        ),
      );
    return record?.pieceKey ?? null;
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

  /** The records a run reads, oldest first: those of the uploaded sessions it took. */
  static async findForJob(organizationId: string, codingSessionIds: string[]) {
    const table = schema.dreamerRecordsTable;
    const sessions = schema.codingSessionsTable;
    // A record is of a session, or of one of its pieces: `<session>-c1`, ...
    const ofTheSessions = sql`exists (
      select 1 from ${sessions} cs
      where cs.id = any(${sql.param(codingSessionIds)}::uuid[])
        and cs.user_id = ${table.userId}
        and (
          ${table.sessionId} = cs.session_id
          or left(${table.sessionId}, length(cs.session_id) + 2) = cs.session_id || '-c'
        )
    )`;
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
        and(
          eq(table.organizationId, organizationId),
          ofTheSessions,
          // A tombstoned piece's record, recreated by an older worker, is
          // not evidence.
          sql`not exists (
            select 1 from ${schema.dreamerTombstonesTable} t
            where t.organization_id = ${table.organizationId}
              and t.user_id = ${table.userId}
              and t.piece_key = ${table.sessionId}
          )`,
        ),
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
  createdAt: schema.dreamerRecordsTable.createdAt,
  updatedAt: schema.dreamerRecordsTable.updatedAt,
  taskCount: sql<number>`jsonb_array_length(${schema.dreamerRecordsTable.tasks})`,
  problemCount: sql<number>`jsonb_array_length(${schema.dreamerRecordsTable.problems})`,
};

const fullColumns = {
  ...summaryColumns,
  tasks: schema.dreamerRecordsTable.tasks,
  problems: schema.dreamerRecordsTable.problems,
};
