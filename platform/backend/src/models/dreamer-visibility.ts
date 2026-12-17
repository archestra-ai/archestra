import { defaultThresholds } from "@archestra/dreamer-rs";
import { and, eq, getTableName, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { schema } from "@/database";
import { canonicalRepoSql } from "@/services/dreamer-canonical-repo";
import type { DreamerPieceRef } from "@/types/dreamer";
import {
  dreamerSnapshotHashesSql,
  dreamerWithdrawnSql,
  pieceRefsOf,
  proposalRecordIds,
} from "./dreamer-evidence";

/**
 * Which items a list keeps: the shared ones ("shared"; no record is), or the
 * viewer's ("mine") or one person's (their user id). An insight is a
 * person's when all its entries are theirs: one shared with others is under
 * "shared", not under each of them. A proposal is under "shared" when its
 * audience is the team, else under each person it cites. A record is its
 * person's.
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
 * - A personal insight is visible to the people its entries (the tasks and
 *   problems it cites) come from; inside it each of them sees their own
 *   entries. A `team` (shared) one is visible to everyone in the
 *   organization, with all its entries. An insight's scope is `team` when
 *   its entries come from at least the organization's `teamPeople` threshold
 *   of people (the dreamer settings, read as at least 2).
 * - A proposal's audience comes from its citations as written (the
 *   snapshot), less the pieces retracted since; one not snapshotted yet reads
 *   them from its links, as the snapshot would. It is the team when they all
 *   bind to one known canonical repo and come from at least `teamPeople`
 *   people (at least 2); otherwise it is personal, visible only to the people
 *   it cites. The scope a proposal was stored with is not read: a team
 *   proposal of one person is that person's. Every read of a proposal (list,
 *   count, page, the proposals of an insight, its scope, its body) goes
 *   through `proposalTeam` and `proposalCites`.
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
    if (owner === "shared") return proposalTeam();
    return sql`(not ${proposalTeam()} and ${proposalCites(
      owner === "mine" ? viewer.userId : owner,
    )})`;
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
      viewer.admin
        ? undefined
        : sql`(${proposalTeam()} or ${proposalCites(viewer.userId)})`,
    );
  },
};

/**
 * Whether the insights row is a team insight: its entries come from at least
 * the organization's `teamPeople` threshold of people.
 */
export function insightTeam(): SQL<boolean> {
  return sql<boolean>`(${insightPeopleCount()} >= ${teamPeople(
    qualified(schema.dreamerInsightsTable.organizationId),
  )})`;
}

/**
 * Whether the proposals row's audience is the team: it was made for the team,
 * and its live citations still all bind to one known canonical repo and come
 * from at least `teamPeople` people (at least 2). Reading only ever narrows
 * the stored scope: a personal proposal stays personal.
 */
export function proposalTeam(): SQL<boolean> {
  return sql<boolean>`(${qualified(schema.dreamerProposalsTable.scope)} = 'team' and coalesce((
    select count(distinct pc.user_id) >= ${teamPeople(
      qualified(schema.dreamerProposalsTable.organizationId),
    )}
      and count(distinct pc.canonical_repo) = 1
      and bool_and(pc.canonical_repo is not null)
    from (${proposalCitations()}) pc
  ), false))`;
}

/** Whether one of the proposals row's live citations is the person's. */
function proposalCites(userId: string): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from (${proposalCitations()}) pc where pc.user_id = ${userId}
  )`;
}

/** Whether the proposals row's live citations all bind to one known canonical repo. */
export function proposalOneRepo(): SQL<boolean> {
  return sql<boolean>`coalesce((
    select count(distinct pc.canonical_repo) = 1
      and bool_and(pc.canonical_repo is not null)
    from (${proposalCitations()}) pc
  ), false)`;
}

/**
 * The one canonical repo the proposals row's live citations all bind to, or
 * null when they bind to several, to none, or to an unknown one.
 */
export function proposalCanonicalRepo(): SQL<string | null> {
  return sql<string | null>`(
    select case when count(distinct pc.canonical_repo) = 1
      and bool_and(pc.canonical_repo is not null)
      then min(pc.canonical_repo) end
    from (${proposalCitations()}) pc
  )`;
}

/**
 * The pieces of the proposals row's live citations, sorted; with
 * `promptHashes`, as a snapshot keeps them (`DreamerPieceSnapshot`).
 */
export function proposalPieces(
  options: { promptHashes?: boolean } = {},
): SQL<DreamerPieceRef[]> {
  return pieceRefsOf({
    userId: sql`pc.user_id`,
    pieceKey: sql`pc.piece_key`,
    promptHashes: options.promptHashes ? sql`pc.prompt_hashes` : undefined,
    from: sql`from (${proposalCitations()}) pc`,
  });
}

/** The people the proposals row's live citations come from, sorted. */
export function proposalPeople(): SQL<string[]> {
  return sql<string[]>`coalesce((
    select jsonb_agg(distinct pc.user_id order by pc.user_id)
    from (${proposalCitations()}) pc
  ), '[]'::jsonb)`;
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
 * How many people the proposals row's live citations come from: all of
 * them, not only those the viewer may see.
 */
export function proposalPeopleCount(): SQL<number> {
  return sql<number>`(
    select count(distinct pc.user_id)::int from (${proposalCitations()}) pc
  )`.mapWith(Number);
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

/**
 * The organization's `teamPeople` threshold, read as at least 2: one person
 * is never a team.
 */
function teamPeople(organizationId: SQL): SQL<number> {
  return sql<number>`greatest(2, coalesce(
    (select (ds.thresholds->>'teamPeople')::int from ${schema.dreamerSettingsTable} ds
     where ds.organization_id = ${organizationId}),
    ${DEFAULT_TEAM_PEOPLE}
  ))`;
}

/**
 * The proposals row's live citations, as rows `(user_id, canonical_repo,
 * piece_key, prompt_hashes)`, the last a jsonb array or null:
 * its snapshot less the pieces a tombstone withdraws (`dreamerWithdrawnSql`);
 * for a row not snapshotted yet, the records its links reach (what
 * `snapshotCitations` would write), less the withdrawn ones.
 */
function proposalCitations(): SQL {
  const proposals = schema.dreamerProposalsTable;
  const citations = qualified(proposals.citations);
  const organizationId = qualified(proposals.organizationId);
  return sql`
    select pce.e ->> 'userId' as user_id, pce.e ->> 'canonicalRepo' as canonical_repo,
      pce.e ->> 'pieceKey' as piece_key, pce.e -> 'promptHashes' as prompt_hashes
    from jsonb_array_elements(
      case when jsonb_typeof(${citations}) = 'array' then ${citations} else '[]'::jsonb end
    ) as pce(e)
    where not ${dreamerWithdrawnSql({
      organizationId,
      userId: sql`pce.e ->> 'userId'`,
      pieceKey: sql`pce.e ->> 'pieceKey'`,
      promptHashes: dreamerSnapshotHashesSql(sql`pce.e -> 'promptHashes'`),
    })}
    union all
    select plr.user_id, ${canonicalRepoSql(sql`plr.repo`)}, plr.session_id,
      to_jsonb(plr.prompt_hashes)
    from ${schema.dreamerRecordsTable} plr
    where ${citations} is null
      and plr.id in (${proposalRecordIds(qualified(proposals.id))})
      and not ${dreamerWithdrawnSql({
        organizationId: sql`plr.organization_id`,
        userId: sql`plr.user_id`,
        pieceKey: sql`plr.session_id`,
        promptHashes: sql`plr.prompt_hashes`,
      })}`;
}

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
