import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import {
  type CanonicalRepo,
  canonicalRepoSql,
} from "@/services/dreamer-canonical-repo";
import { dreamerPieceOfSessionSql } from "./dreamer-evidence";
import {
  type DreamerOwnerFilter,
  type DreamerViewer,
  dreamerVisibility,
} from "./dreamer-visibility";
import { idArrayCondition } from "./id-array-condition";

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

  /**
   * The records a run reads, oldest first: those of the uploaded sessions it
   * took (`dreamerPieceOfSessionSql`), and `recordIds` (the entries of the
   * insights it groups into).
   */
  static async findForJob(
    organizationId: string,
    params: { codingSessionIds: string[]; recordIds?: string[] },
  ) {
    const table = schema.dreamerRecordsTable;
    const sessions = schema.codingSessionsTable;
    const ofTheSessions = sql`exists (
      select 1 from ${sessions} cs
      where cs.id = any(${sql.param(params.codingSessionIds)}::uuid[])
        and cs.organization_id = ${table.organizationId}
        and cs.user_id = ${table.userId}
        and ${dreamerPieceOfSessionSql({
          pieceKey: table.sessionId,
          sessionId: sql`cs.session_id`,
          organizationId: table.organizationId,
          userId: table.userId,
        })}
    )`;
    const named = sql`${table.id} = any(${sql.param(params.recordIds ?? [])}::uuid[])`;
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
          sql`(${ofTheSessions} or ${named})`,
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

  /**
   * Where and when each of the records is (its repo and day), without its
   * entries; a tombstoned piece's record is left out, as `findForJob` does.
   */
  static async findPlaces(
    organizationId: string,
    recordIds: string[],
  ): Promise<Array<{ id: string; repo: string; day: string }>> {
    if (recordIds.length === 0) return [];
    const table = schema.dreamerRecordsTable;
    return db
      .select({ id: table.id, repo: table.repo, day: table.day })
      .from(table)
      .where(
        and(
          eq(table.organizationId, organizationId),
          idArrayCondition(table.id, recordIds),
          sql`not exists (
            select 1 from ${schema.dreamerTombstonesTable} t
            where t.organization_id = ${table.organizationId}
              and t.user_id = ${table.userId}
              and t.piece_key = ${table.sessionId}
          )`,
        ),
      );
  }

  /**
   * Every piece of the organization's people since `since` (`YYYY-MM-DD`),
   * whether or not a run takes its session: each record that is evidence,
   * and each piece the Miner skipped as private (by its session's last day),
   * which counts in no denominator. Corpus statistics are measured against
   * these.
   */
  static async findCorpusWindow(params: {
    organizationId: string;
    since: string;
  }): Promise<DreamerCorpusPiece[]> {
    const { organizationId, since } = params;
    const rows = await db.execute<{
      piece_key: string;
      user_id: string;
      day: string;
      canonical_repo: CanonicalRepo | null;
      skipped: boolean;
      task_only: boolean;
      friction: number | null;
    }>(sql`
      select r.session_id as piece_key, r.user_id, r.day::text as day,
        ${canonicalRepoSql(sql`r.repo`)} as canonical_repo,
        false as skipped,
        jsonb_array_length(r.problems) = 0 as task_only,
        r.friction
      from dreamer_records r
      where r.organization_id = ${organizationId}
        and r.day >= ${since}::date
        and not exists (
          select 1 from dreamer_tombstones t
          where t.organization_id = r.organization_id
            and t.user_id = r.user_id and t.piece_key = r.session_id
        )
      union all
      select p.key, cs.user_id, (cs.ended_at at time zone 'UTC')::date::text,
        ${canonicalRepoSql(sql`cs.repo`)}, true, false, null
      from coding_sessions cs
      cross join lateral jsonb_each(
        case when jsonb_typeof(cs.miner_state -> 'pieces') = 'object'
          then cs.miner_state -> 'pieces' else '{}'::jsonb end
      ) p
      where cs.organization_id = ${organizationId}
        and cs.ended_at is not null
        and (cs.ended_at at time zone 'UTC')::date >= ${since}::date
        and coalesce(p.value ->> 'skipped', '') <> ''
        and not exists (
          select 1 from dreamer_records r2
          where r2.organization_id = cs.organization_id
            and r2.user_id = cs.user_id and r2.session_id = p.key
        )
      order by 1, 2`);
    return rows.rows.map((row) => ({
      pieceKey: row.piece_key,
      userId: row.user_id,
      day: row.day,
      canonicalRepo: row.canonical_repo,
      skipped: row.skipped,
      taskOnly: row.task_only,
      friction: row.friction ?? 0,
    }));
  }
}

export default DreamerRecordModel;

/** One piece of the corpus window. */
export type DreamerCorpusPiece = {
  pieceKey: string;
  userId: string;
  day: string;
  canonicalRepo: CanonicalRepo | null;
  /** Skipped as private: counted in no denominator. */
  skipped: boolean;
  /** Tasks but no problems: still part of the work done. */
  taskOnly: boolean;
  /** `tool_errors + 2 * interruptions`; 0 for a record mined before it was kept. */
  friction: number;
};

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
