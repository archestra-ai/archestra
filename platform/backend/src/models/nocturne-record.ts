import type * as Wire from "@archestra/nocturne-rs/wire";
import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import type { SelectedFields } from "drizzle-orm/pg-core";
import db, { schema } from "@/database";
import { idArrayCondition } from "./id-array-condition";
import {
  type CanonicalRepo,
  canonicalRepoSql,
} from "./nocturne-canonical-repo";
import {
  nocturnePieceOfSessionSql,
  nocturneWithdrawnSql,
} from "./nocturne-evidence";
import {
  type NocturneOwnerFilter,
  type NocturneViewer,
  nocturneVisibility,
} from "./nocturne-visibility";

class NocturneRecordModel {
  /** A page of the records the viewer may read, newest session day first. */
  static async findPage(params: {
    viewer: NocturneViewer;
    limit: number;
    offset: number;
    owner?: NocturneOwnerFilter;
  }) {
    const where = and(
      nocturneVisibility.record(params.viewer),
      nocturneVisibility.recordOwner(params.viewer, params.owner),
    );
    const [rows, [{ total }]] = await Promise.all([
      selectWithPerson(summaryColumns)
        .where(where)
        .orderBy(
          desc(schema.nocturneRecordsTable.day),
          desc(schema.nocturneRecordsTable.createdAt),
          desc(schema.nocturneRecordsTable.id),
        )
        .limit(params.limit)
        .offset(params.offset),
      db
        .select({ total: count() })
        .from(schema.nocturneRecordsTable)
        .where(where),
    ]);
    return { rows, total };
  }

  /** The people with a record in the organization, by name. */
  static async findPeople(organizationId: string) {
    return db
      .selectDistinct({
        userId: schema.nocturneRecordsTable.userId,
        name: schema.usersTable.name,
      })
      .from(schema.nocturneRecordsTable)
      .innerJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.nocturneRecordsTable.userId),
      )
      .where(eq(schema.nocturneRecordsTable.organizationId, organizationId))
      .orderBy(asc(schema.usersTable.name));
  }

  /** The record, with its tasks and problems, when the viewer may read it. */
  static async findById(params: { viewer: NocturneViewer; id: string }) {
    const [record] = await selectWithPerson(fullColumns)
      .where(
        and(
          eq(schema.nocturneRecordsTable.id, params.id),
          nocturneVisibility.record(params.viewer),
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
    const records = schema.nocturneRecordsTable;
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

  /** The records among `ids` that items of the viewer's organization quote. */
  static async findEntrySources(params: {
    viewer: NocturneViewer;
    ids: string[];
  }) {
    if (params.ids.length === 0) return [];
    return selectWithPerson(fullColumns).where(
      and(
        inArray(schema.nocturneRecordsTable.id, params.ids),
        eq(
          schema.nocturneRecordsTable.organizationId,
          params.viewer.organizationId,
        ),
      ),
    );
  }

  /**
   * The records a run reads, oldest first: those of the uploaded sessions it
   * took (`nocturnePieceOfSessionSql`), and `recordIds` (the entries of the
   * insights it groups into).
   */
  static async findForJob(
    organizationId: string,
    params: { codingSessionIds: string[]; recordIds?: string[] },
  ) {
    const table = schema.nocturneRecordsTable;
    const sessions = schema.codingSessionsTable;
    const ofTheSessions = sql`exists (
      select 1 from ${sessions} cs
      where cs.id = any(${sql.param(params.codingSessionIds)}::uuid[])
        and cs.organization_id = ${table.organizationId}
        and cs.user_id = ${table.userId}
        and ${nocturnePieceOfSessionSql({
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
          sql`not ${withdrawn(table)}`,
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
  ): Promise<
    Array<{ id: string; canonicalRepo: CanonicalRepo | null; day: string }>
  > {
    if (recordIds.length === 0) return [];
    const table = schema.nocturneRecordsTable;
    return db
      .select({
        id: table.id,
        canonicalRepo: canonicalRepoSql(table.repo),
        day: table.day,
      })
      .from(table)
      .where(
        and(
          eq(table.organizationId, organizationId),
          idArrayCondition(table.id, recordIds),
          sql`not ${withdrawn(table)}`,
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
  }): Promise<NocturneCorpusPiece[]> {
    const { organizationId, since } = params;
    const rows = await db.execute<NocturneCorpusPiece>(sql`
      select r.session_id as "pieceKey", r.user_id as "userId", r.day::text as day,
        ${canonicalRepoSql(sql`r.repo`)} as "canonicalRepo",
        false as skipped,
        r.friction,
        array(
          select distinct entry ->> 'skill'
          from jsonb_array_elements(r.tasks || r.problems) entry
          where coalesce(entry ->> 'skill', '') <> ''
          order by 1
        ) as skills,
        jsonb_array_length(r.problems) as problems,
        array(
          select distinct entry ->> 'skill'
          from jsonb_array_elements(r.problems) entry
          where coalesce(entry ->> 'skill', '') <> ''
          order by 1
        ) as blamed,
        r.loads
      from dreamer_records r
      where r.organization_id = ${organizationId}
        and r.day >= ${since}::date
        and not ${nocturneWithdrawnSql({
          organizationId: sql`r.organization_id`,
          userId: sql`r.user_id`,
          pieceKey: sql`r.session_id`,
          promptHashes: sql`r.prompt_hashes`,
        })}
      union all
      select p.key, cs.user_id, (cs.ended_at at time zone 'UTC')::date::text,
        ${canonicalRepoSql(sql`cs.repo`)}, true, 0, '{}'::text[], 0,
        '{}'::text[], null::jsonb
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
    return rows.rows;
  }
}

export default NocturneRecordModel;

/** One piece of the corpus window. */
export type NocturneCorpusPiece = {
  pieceKey: string;
  userId: string;
  day: string;
  canonicalRepo: CanonicalRepo | null;
  /** Skipped as private: counted in no denominator. */
  skipped: boolean;
  /** `tool_errors + 2 * interruptions`; 0 for a skipped piece. */
  friction: number;
  /** The skills its tasks and problems name, each once. */
  skills: string[];
  problems: number;
  /** The skills its problems name, each once. */
  blamed: string[];
  /** Null for a record made before they were counted. */
  loads: Wire.PieceLoads | null;
};

// === internal ===

/** A tombstone withdraws the records row (`nocturneWithdrawnSql`). */
function withdrawn(table: typeof schema.nocturneRecordsTable) {
  return nocturneWithdrawnSql({
    organizationId: table.organizationId,
    userId: table.userId,
    pieceKey: table.sessionId,
    promptHashes: table.promptHashes,
  });
}

/** The records with their person, whose name the columns may read. */
function selectWithPerson<T extends SelectedFields>(columns: T) {
  return db
    .select(columns)
    .from(schema.nocturneRecordsTable)
    .innerJoin(
      schema.usersTable,
      eq(schema.usersTable.id, schema.nocturneRecordsTable.userId),
    );
}

const summaryColumns = {
  id: schema.nocturneRecordsTable.id,
  userId: schema.nocturneRecordsTable.userId,
  userName: schema.usersTable.name,
  sessionId: schema.nocturneRecordsTable.sessionId,
  repo: schema.nocturneRecordsTable.repo,
  project: schema.nocturneRecordsTable.project,
  day: schema.nocturneRecordsTable.day,
  title: schema.nocturneRecordsTable.title,
  promptsReviewed: schema.nocturneRecordsTable.promptsReviewed,
  minerVersion: schema.nocturneRecordsTable.minerVersion,
  createdAt: schema.nocturneRecordsTable.createdAt,
  updatedAt: schema.nocturneRecordsTable.updatedAt,
  taskCount: sql<number>`jsonb_array_length(${schema.nocturneRecordsTable.tasks})`,
  problemCount: sql<number>`jsonb_array_length(${schema.nocturneRecordsTable.problems})`,
};

const fullColumns = {
  ...summaryColumns,
  tasks: schema.nocturneRecordsTable.tasks,
  problems: schema.nocturneRecordsTable.problems,
  triage: schema.nocturneRecordsTable.triage,
};
