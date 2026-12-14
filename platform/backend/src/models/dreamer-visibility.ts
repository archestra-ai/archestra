import { and, eq, getTableName, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { schema } from "@/database";

/**
 * Who reads dreamer data. `seesAll` is set only for a holder of
 * `dreamer:admin`: on a list when they ask for everyone's items, on a single
 * item always.
 */
export type DreamerViewer = {
  userId: string;
  organizationId: string;
  seesAll: boolean;
};

/**
 * What a viewer may see of dreamer data is decided here, and only here.
 *
 * - A record is visible to the person whose session it is.
 * - An insight, lesson or proposal is visible when one of its entries (the
 *   tasks and problems it cites, directly or through its insights and
 *   lessons) comes from a record visible through the item: the viewer's own,
 *   or, when the item's scope is `team`, one of a person who shares a team
 *   with the viewer. An insight's scope is `team` when all its entries come
 *   from records of one repo; lessons and proposals carry their scope.
 * - Inside an item the viewer opens, they see the entries that rule lets
 *   through, and no others.
 * - `seesAll` sees everything in the organization.
 */
export const dreamerVisibility = {
  /** A row of the records table the viewer may read as a record. */
  record(viewer: DreamerViewer): SQL | undefined {
    return and(
      eq(schema.dreamerRecordsTable.organizationId, viewer.organizationId),
      viewer.seesAll
        ? undefined
        : eq(schema.dreamerRecordsTable.userId, viewer.userId),
    );
  },

  /**
   * A row of the records table whose entries the viewer may see inside an
   * item of the given scope.
   */
  entrySource(viewer: DreamerViewer, params: { team: boolean }): SQL {
    return entryOwnerVisible(viewer, {
      owner: qualified(schema.dreamerRecordsTable.userId),
      team: params.team ? sql`true` : sql`false`,
    });
  },

  /** A row of the insights table the viewer may see. */
  insight(viewer: DreamerViewer): SQL | undefined {
    return and(
      eq(schema.dreamerInsightsTable.organizationId, viewer.organizationId),
      viewer.seesAll
        ? undefined
        : itemHasVisibleEntry(viewer, {
            recordIds: insightRecordIds(
              qualified(schema.dreamerInsightsTable.id),
            ),
            team: sql`coalesce(${insightTeamRepo()}, '') <> ''`,
          }),
    );
  },

  /** A row of the lessons table the viewer may see. */
  lesson(viewer: DreamerViewer): SQL | undefined {
    return and(
      eq(schema.dreamerLessonsTable.organizationId, viewer.organizationId),
      viewer.seesAll
        ? undefined
        : itemHasVisibleEntry(viewer, {
            recordIds: lessonRecordIds(
              qualified(schema.dreamerLessonsTable.id),
            ),
            team: sql`${qualified(schema.dreamerLessonsTable.scope)} = 'team'`,
          }),
    );
  },

  /** A row of the proposals table the viewer may see. */
  proposal(viewer: DreamerViewer): SQL | undefined {
    return and(
      eq(schema.dreamerProposalsTable.organizationId, viewer.organizationId),
      viewer.seesAll
        ? undefined
        : itemHasVisibleEntry(viewer, {
            recordIds: proposalRecordIds(
              qualified(schema.dreamerProposalsTable.id),
            ),
            team: sql`${qualified(schema.dreamerProposalsTable.scope)} = 'team'`,
          }),
    );
  },
};

/**
 * The one repo all entries of the insights row come from, or null when they
 * come from several (or from none). An insight with a repo is a team insight.
 */
export function insightTeamRepo(): SQL<string | null> {
  return sql<string | null>`(
    select case when count(distinct tr.repo) = 1 then nullif(min(tr.repo), '') end
    from ${schema.dreamerInsightEntriesTable} tie
    join ${schema.dreamerRecordsTable} tr on tr.id = tie.record_id
    where tie.insight_id = ${qualified(schema.dreamerInsightsTable.id)}
  )`;
}

/**
 * The column with its table's name, for a subquery that refers to the outer
 * row. Drizzle leaves a column of a one-table select unqualified in the select
 * list, where it would bind to a table of the subquery instead.
 */
export function qualified(column: AnyPgColumn): SQL {
  return sql`${sql.identifier(getTableName(column.table))}.${sql.identifier(column.name)}`;
}

// === internal ===

/** Some record among `recordIds` lets the viewer see the item. */
function itemHasVisibleEntry(
  viewer: DreamerViewer,
  params: { recordIds: SQL; team: SQL },
): SQL {
  return sql`exists (
    select 1 from ${schema.dreamerRecordsTable} vr
    where vr.id in (${params.recordIds})
      and ${entryOwnerVisible(viewer, { owner: sql`vr.user_id`, team: params.team })}
  )`;
}

/**
 * An entry whose record belongs to `owner` is visible through an item of
 * scope `team`: the record is the viewer's, or the item is a team item and
 * the owner shares a team with the viewer.
 */
function entryOwnerVisible(
  viewer: DreamerViewer,
  params: { owner: SQL; team: SQL },
): SQL {
  if (viewer.seesAll) return sql`true`;
  return sql`(
    ${params.owner} = ${viewer.userId}
    or (${params.team} and exists (
      select 1
      from ${schema.teamMembersTable} mine
      join ${schema.teamMembersTable} theirs on theirs.team_id = mine.team_id
      join ${schema.teamsTable} shared on shared.id = mine.team_id
      where mine.user_id = ${viewer.userId}
        and theirs.user_id = ${params.owner}
        and shared.organization_id = ${viewer.organizationId}
    ))
  )`;
}

/** The records an insight's entries come from. */
function insightRecordIds(insightId: SQL): SQL {
  return sql`select ie.record_id from ${schema.dreamerInsightEntriesTable} ie where ie.insight_id = ${insightId}`;
}

/** The records a lesson's entries come from: its own and its insights'. */
function lessonRecordIds(lessonId: SQL): SQL {
  return sql`
    select le.record_id from ${schema.dreamerLessonEntriesTable} le
    where le.lesson_id = ${lessonId}
    union
    select lie.record_id from ${schema.dreamerLessonInsightsTable} li
    join ${schema.dreamerInsightEntriesTable} lie on lie.insight_id = li.insight_id
    where li.lesson_id = ${lessonId}`;
}

/** The records a proposal's entries come from, through its lessons. */
function proposalRecordIds(proposalId: SQL): SQL {
  return sql`
    select ple.record_id from ${schema.dreamerProposalLessonsTable} pl
    join ${schema.dreamerLessonEntriesTable} ple on ple.lesson_id = pl.lesson_id
    where pl.proposal_id = ${proposalId}
    union
    select pie.record_id from ${schema.dreamerProposalLessonsTable} pl2
    join ${schema.dreamerLessonInsightsTable} pli on pli.lesson_id = pl2.lesson_id
    join ${schema.dreamerInsightEntriesTable} pie on pie.insight_id = pli.insight_id
    where pl2.proposal_id = ${proposalId}`;
}
