import { defaultThresholds } from "@archestra/nocturne-rs";
import { MIN_TEAM_PEOPLE } from "@archestra/shared/nocturne";
import { and, eq, getTableName, not, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { schema } from "@/database";
import { type NocturnePieceSnapshot } from "@/types/nocturne";
import { nocturneSnapshotWithdrawnSql, pieceRefsOf } from "./nocturne-evidence";

/**
 * Which items a list keeps: the team's ("shared"), the viewer's own
 * ("mine"), or one person's (their user id). An insight or a proposal is the
 * team's when it is of the `team` scope, and a person's own when it cites
 * them and is not the team's; by user id, insights keep the team's that cite
 * them too. A record is its person's.
 */
export type NocturneOwnerFilter = "mine" | "shared" | (string & {});

/** Who reads nocturne data. */
export type NocturneViewer = {
  userId: string;
  organizationId: string;
  /**
   * One of `ARCHESTRA_NOCTURNE_ADMIN`: sees every record, with other
   * people's names anonymized.
   */
  admin?: boolean;
};

/**
 * What a viewer may see of nocturne data is decided here, and only here
 * (D50). The sessions it comes from are the team's already, so how many
 * people an item rests on decides where a change may go (the sink), not who
 * may read it.
 *
 * - A record is visible to the person whose session it is, and to a nocturne
 *   admin (`ARCHESTRA_NOCTURNE_ADMIN`); the service anonymizes other people's
 *   names for the admin.
 * - Every insight and proposal of the organization, with all its entries,
 *   is visible to everyone in it, but for a personal handoff: a brief about
 *   one person's own work (their reviews, their permissions) is theirs alone,
 *   and a handoff citing anyone else's sessions is shown to no one.
 * - A proposal's citations are read as written (the snapshot), less the
 *   pieces withdrawn since.
 */
export const nocturneVisibility = {
  /** A row of the records table the viewer may read as a record. */
  record(viewer: NocturneViewer): SQL | undefined {
    return and(
      eq(schema.nocturneRecordsTable.organizationId, viewer.organizationId),
      viewer.admin
        ? undefined
        : eq(schema.nocturneRecordsTable.userId, viewer.userId),
    );
  },

  /** A row of the records table that the owner filter keeps. */
  recordOwner(
    viewer: NocturneViewer,
    owner?: NocturneOwnerFilter,
  ): SQL | undefined {
    if (owner === undefined) return undefined;
    if (owner === "shared") return sql`false`;
    return eq(
      schema.nocturneRecordsTable.userId,
      owner === "mine" ? viewer.userId : owner,
    );
  },

  /** A row of the insights table that the owner filter keeps. */
  insightOwner(
    viewer: NocturneViewer,
    owner?: NocturneOwnerFilter,
  ): SQL | undefined {
    if (owner === undefined) return undefined;
    if (owner === "shared") return insightTeam();
    if (owner === "mine") {
      return and(insightCites(viewer.userId), not(insightTeam()));
    }
    return insightCites(owner);
  },

  /** A row of the proposals table that the owner filter keeps. */
  proposalOwner(
    viewer: NocturneViewer,
    owner?: NocturneOwnerFilter,
  ): SQL | undefined {
    if (owner === undefined) return undefined;
    if (owner === "shared")
      return eq(schema.nocturneProposalsTable.scope, "team");
    return and(
      proposalCites(owner === "mine" ? viewer.userId : owner),
      eq(schema.nocturneProposalsTable.scope, "personal"),
    );
  },

  /** A row of the insights table the viewer may see. */
  insight(viewer: NocturneViewer): SQL {
    return eq(
      schema.nocturneInsightsTable.organizationId,
      viewer.organizationId,
    );
  },

  /** A row of the proposals table the viewer may see. */
  proposal(viewer: NocturneViewer): SQL {
    const proposals = schema.nocturneProposalsTable;
    return sql`(${eq(proposals.organizationId, viewer.organizationId)} and (
      ${proposals.changeKind} <> 'handoff' or ${proposals.scope} <> 'personal'
      or ${proposalCitesOnly(viewer.userId)}
    ))`;
  },
};

/**
 * Whether the insights row is a team insight: its entries come from at least
 * the organization's `teamPeople` threshold of people, enough for a change
 * to a repository.
 */
export function insightTeam(): SQL<boolean> {
  return sql<boolean>`(${insightPeopleCount()} >= ${teamPeople(
    qualified(schema.nocturneInsightsTable.organizationId),
  )})`;
}

/** Whether one of the insights row's entries is the person's. */
function insightCites(userId: string): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from ${schema.nocturneRecordsTable} orr
    where orr.id in (${insightRecordIds(qualified(schema.nocturneInsightsTable.id))})
      and orr.user_id = ${userId}
  )`;
}

/** Whether one of the proposals row's live citations is the person's. */
function proposalCites(userId: string): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from (${proposalCitations()}) pc
    where pc.user_id = ${userId}
  )`;
}

/** Whether the proposals row has live citations, and all of them are the person's. */
export function proposalCitesOnly(userId: string): SQL<boolean> {
  return sql<boolean>`(${proposalCites(userId)} and not exists (
    select 1 from (${proposalCitations()}) pco
    where pco.user_id <> ${userId}
  ))`;
}

/**
 * Whether one of the proposals row's live citations is the piece: of its
 * person, by its key.
 */
export function proposalCitesPiece(piece: {
  userId: SQL | AnyPgColumn;
  pieceKey: SQL | AnyPgColumn;
}): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from (${proposalCitations()}) pcp
    where pcp.user_id = ${piece.userId} and pcp.piece_key = ${piece.pieceKey}
  )`;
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
 * The ids of the records the proposals row rests on: its insights' entries'
 * and those its citations name. A run that pins what the proposal says pins
 * these with it, so a withdrawal of one of them finds what may quote it.
 */
export function proposalRecordIds(): SQL<string[]> {
  const proposals = schema.nocturneProposalsTable;
  return sql<string[]>`coalesce((
    select array_agg(distinct fpr.record_id::text order by fpr.record_id::text)
    from (
      select fpie.record_id from ${schema.nocturneProposalInsightsTable} fpi
      join ${schema.nocturneInsightEntriesTable} fpie on fpie.insight_id = fpi.insight_id
      where fpi.proposal_id = ${proposals.id}
      union all
      select fcr.id from ${schema.nocturneRecordsTable} fcr
      join jsonb_array_elements(${proposals.citations}) fce(e)
        on fcr.organization_id = ${proposals.organizationId}
        and fcr.user_id = fce.e ->> 'userId'
        and fcr.session_id = fce.e ->> 'pieceKey'
    ) fpr(record_id)), '{}'::text[])`;
}

/**
 * The pieces of the proposals row's live citations, sorted; with
 * `promptHashes` and `intentPrompts`, as a snapshot keeps them
 * (`NocturnePieceSnapshot`).
 */
export function proposalPieces(
  options: { promptHashes?: boolean; intentPrompts?: boolean } = {},
): SQL<NocturnePieceSnapshot[]> {
  return pieceRefsOf({
    userId: sql`pc.user_id`,
    pieceKey: sql`pc.piece_key`,
    promptHashes: options.promptHashes ? sql`pc.prompt_hashes` : undefined,
    intentPrompts: options.intentPrompts ? sql`pc.intent_prompts` : undefined,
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
    from ${schema.nocturneInsightEntriesTable} tie
    join ${schema.nocturneRecordsTable} tr on tr.id = tie.record_id
    where tie.insight_id = ${qualified(schema.nocturneInsightsTable.id)}
  )`;
}

/** How many people the entries of the insights row come from. */
export function insightPeopleCount(): SQL<number> {
  return sql<number>`(
    select count(distinct pr.user_id)::int from ${schema.nocturneRecordsTable} pr
    where pr.id in (${insightRecordIds(qualified(schema.nocturneInsightsTable.id))})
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
 * The organization's `teamPeople` threshold, read as at least
 * `MIN_TEAM_PEOPLE`, as settings an older version stored may hold less.
 */
function teamPeople(organizationId: SQL): SQL<number> {
  return sql<number>`greatest(${MIN_TEAM_PEOPLE}, coalesce(
    (select (ds.thresholds->>'teamPeople')::int from ${schema.nocturneSettingsTable} ds
     where ds.organization_id = ${organizationId}),
    ${DEFAULT_TEAM_PEOPLE}
  ))`;
}

/**
 * The proposals row's live citations, as rows `(user_id, canonical_repo,
 * piece_key, prompt_hashes, intent_prompts)`, the last two jsonb arrays or
 * null: its snapshot less the pieces a tombstone withdraws
 * (`nocturneWithdrawnSql`).
 */
function proposalCitations(): SQL {
  const proposals = schema.nocturneProposalsTable;
  const citations = qualified(proposals.citations);
  const organizationId = qualified(proposals.organizationId);
  return sql`
    select pce.e ->> 'userId' as user_id, pce.e ->> 'canonicalRepo' as canonical_repo,
      pce.e ->> 'pieceKey' as piece_key, pce.e -> 'promptHashes' as prompt_hashes,
      pce.e -> 'intentPrompts' as intent_prompts
    from jsonb_array_elements(${citations}) as pce(e)
    where not ${nocturneSnapshotWithdrawnSql(organizationId, sql`pce.e`)}`;
}

/** The records an insight's entries come from. */
function insightRecordIds(insightId: SQL): SQL {
  return sql`select ie.record_id from ${schema.nocturneInsightEntriesTable} ie where ie.insight_id = ${insightId}`;
}
