import { defaultThresholds } from "@archestra/dreamer-rs";
import { and, eq, getTableName, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { schema } from "@/database";

/**
 * Which items a list keeps: the shared ones ("shared"; no record is), or the
 * viewer's ("mine") or one person's (their user id). An insight or proposal
 * is a person's when all its entries are theirs: one shared with others is
 * under "shared", not under each of them. A record is its person's.
 */
export type DreamerOwnerFilter = "mine" | "shared" | (string & {});

/** Who reads dreamer data. */
export type DreamerViewer = {
  userId: string;
  organizationId: string;
  /**
   * One of `ARCHESTRA_DREAMER_ADMIN`: sees every record, insight and
   * proposal, with other people's names anonymized.
   */
  admin?: boolean;
};

/**
 * What a viewer may see of dreamer data is decided here, and only here, by
 * whose records it comes from and by an item's scope; there are no dreamer
 * permissions and no teams.
 *
 * - A record is visible to the person whose session it is.
 * - A personal insight or proposal is visible to the people its entries (the
 *   tasks and problems it cites; a proposal's through its lessons and their
 *   insights) come from; inside it each of them sees their own entries. A
 *   `team` (shared) one is visible to everyone in the organization, with all
 *   its entries. An insight's scope is `team` when its entries come from at
 *   least the organization's `teamPeople` threshold of people (the dreamer
 *   settings), the same rule the Curator gives a proposal; a proposal
 *   carries its scope.
 * - A dreamer admin (`ARCHESTRA_DREAMER_ADMIN`) sees every record, and every
 *   insight and proposal as if it were shared; the service anonymizes the
 *   names of other people for them.
 * - Lessons are read only inside a proposal, so the proposal's rule covers
 *   them.
 */
export const dreamerVisibility = {
  /** A row of the records table the viewer may read as a record. */
  record(viewer: DreamerViewer): SQL | undefined {
    return and(
      eq(schema.dreamerRecordsTable.organizationId, viewer.organizationId),
      viewer.admin
        ? undefined
        : eq(schema.dreamerRecordsTable.userId, viewer.userId),
    );
  },

  /** A row of the records table that the owner filter keeps. */
  recordOwner(
    viewer: DreamerViewer,
    owner?: DreamerOwnerFilter,
  ): SQL | undefined {
    if (owner === undefined) return undefined;
    if (owner === "shared") return sql`false`;
    return eq(
      schema.dreamerRecordsTable.userId,
      owner === "mine" ? viewer.userId : owner,
    );
  },

  /** A row of the insights table that the owner filter keeps. */
  insightOwner(
    viewer: DreamerViewer,
    owner?: DreamerOwnerFilter,
  ): SQL | undefined {
    if (owner === undefined) return undefined;
    if (owner === "shared") return insightTeam();
    return onlyRecordsOf(
      insightRecordIds(qualified(schema.dreamerInsightsTable.id)),
      owner === "mine" ? viewer.userId : owner,
    );
  },

  /** A row of the proposals table that the owner filter keeps. */
  proposalOwner(
    viewer: DreamerViewer,
    owner?: DreamerOwnerFilter,
  ): SQL | undefined {
    if (owner === undefined) return undefined;
    if (owner === "shared") {
      return sql`${qualified(schema.dreamerProposalsTable.scope)} = 'team'`;
    }
    return onlyRecordsOf(
      proposalRecordIds(qualified(schema.dreamerProposalsTable.id)),
      owner === "mine" ? viewer.userId : owner,
    );
  },

  /**
   * A row of the records table whose entries the viewer may see inside an
   * item of the given scope. `team` may be a condition on the joined item
   * row, for a query over items of both scopes.
   */
  entrySource(viewer: DreamerViewer, params: { team: boolean | SQL }): SQL {
    const team =
      typeof params.team === "boolean"
        ? params.team
          ? sql`true`
          : sql`false`
        : params.team;
    return entryOwnerVisible(viewer, {
      owner: qualified(schema.dreamerRecordsTable.userId),
      team,
    });
  },

  /** A row of the insights table the viewer may see. */
  insight(viewer: DreamerViewer): SQL | undefined {
    return and(
      eq(schema.dreamerInsightsTable.organizationId, viewer.organizationId),
      itemHasVisibleEntry(viewer, {
        recordIds: insightRecordIds(qualified(schema.dreamerInsightsTable.id)),
        team: insightTeam(),
      }),
    );
  },

  /** A row of the proposals table the viewer may see. */
  proposal(viewer: DreamerViewer): SQL | undefined {
    return and(
      eq(schema.dreamerProposalsTable.organizationId, viewer.organizationId),
      itemHasVisibleEntry(viewer, {
        recordIds: proposalRecordIds(
          qualified(schema.dreamerProposalsTable.id),
        ),
        team: sql`${qualified(schema.dreamerProposalsTable.scope)} = 'team'`,
      }),
    );
  },
};

/**
 * Whether the insights row is a team insight: its entries come from at least
 * the organization's `teamPeople` threshold of people.
 */
export function insightTeam(): SQL<boolean> {
  return sql<boolean>`(${insightPeopleCount()} >= coalesce(
    (select (ds.thresholds->>'teamPeople')::int from ${schema.dreamerSettingsTable} ds
     where ds.organization_id = ${qualified(schema.dreamerInsightsTable.organizationId)}),
    ${DEFAULT_TEAM_PEOPLE}
  ))`;
}

/**
 * The one repo all entries of the insights row come from, or null when they
 * come from several (or from none).
 */
export function insightRepo(): SQL<string | null> {
  return sql<string | null>`(
    select case when count(distinct tr.repo) = 1 then nullif(min(tr.repo), '') end
    from ${schema.dreamerInsightEntriesTable} tie
    join ${schema.dreamerRecordsTable} tr on tr.id = tie.record_id
    where tie.insight_id = ${qualified(schema.dreamerInsightsTable.id)}
  )`;
}

/**
 * How many people the entries of the insights row come from: all its
 * entries, not only those the viewer may see.
 */
export function insightPeopleCount(): SQL<number> {
  return peopleCount(
    insightRecordIds(qualified(schema.dreamerInsightsTable.id)),
  );
}

/**
 * How many people the entries of the proposals row come from, through its
 * lessons and their insights: all its entries, not only those the viewer may
 * see.
 */
export function proposalPeopleCount(): SQL<number> {
  return peopleCount(
    proposalRecordIds(qualified(schema.dreamerProposalsTable.id)),
  );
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

const DEFAULT_TEAM_PEOPLE: number = JSON.parse(defaultThresholds()).team_people;

/** The item is shared, or one of the records among `recordIds` is the viewer's. */
function itemHasVisibleEntry(
  viewer: DreamerViewer,
  params: { recordIds: SQL; team: SQL },
): SQL {
  return sql`(${params.team} or ${viewer.admin ? sql`true` : sql`false`} or exists (
    select 1 from ${schema.dreamerRecordsTable} vr
    where vr.id in (${params.recordIds})
      and vr.user_id = ${viewer.userId}
  ))`;
}

/**
 * An entry whose record belongs to `owner` is visible through an item when
 * the record is the viewer's or the item is shared (`team`).
 */
function entryOwnerVisible(
  viewer: DreamerViewer,
  params: { owner: SQL; team: SQL },
): SQL {
  return sql`(${params.owner} = ${viewer.userId} or ${params.team} or ${viewer.admin ? sql`true` : sql`false`})`;
}

/** The records among `recordIds` all belong to `userId`, and there is one. */
function onlyRecordsOf(recordIds: SQL, userId: string): SQL {
  return sql`(exists (
    select 1 from ${schema.dreamerRecordsTable} orr
    where orr.id in (${recordIds}) and orr.user_id = ${userId}
  ) and not exists (
    select 1 from ${schema.dreamerRecordsTable} orr
    where orr.id in (${recordIds}) and orr.user_id <> ${userId}
  ))`;
}

/** How many people the records among `recordIds` belong to. */
function peopleCount(recordIds: SQL): SQL<number> {
  return sql<number>`(
    select count(distinct pr.user_id)::int from ${schema.dreamerRecordsTable} pr
    where pr.id in (${recordIds})
  )`.mapWith(Number);
}

/** The records an insight's entries come from. */
function insightRecordIds(insightId: SQL): SQL {
  return sql`select ie.record_id from ${schema.dreamerInsightEntriesTable} ie where ie.insight_id = ${insightId}`;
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
