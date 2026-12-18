import { defaultThresholds } from "@archestra/dreamer-rs";
import { and, eq, getTableName, not, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { schema } from "@/database";
import { canonicalRepoSql } from "@/services/dreamer-canonical-repo";
import { type DreamerPieceSnapshot, MIN_TEAM_PEOPLE } from "@/types/dreamer";
import {
  dreamerSnapshotHashesSql,
  dreamerWithdrawnSql,
  pieceRefsOf,
  proposalRecordIds,
} from "./dreamer-evidence";

/**
 * Which items a list keeps: the team's ("shared"), the viewer's own
 * ("mine"), or those that cite one person (their user id). An insight or a
 * proposal is the team's when it is of the `team` scope, and the viewer's own
 * when it cites them and is not the team's. A record is its person's.
 */
export type DreamerOwnerFilter = "mine" | "shared" | (string & {});

/** Who reads dreamer data. */
export type DreamerViewer = {
  userId: string;
  organizationId: string;
  /**
   * One of `ARCHESTRA_DREAMER_ADMIN`: sees every record, with other
   * people's names anonymized.
   */
  admin?: boolean;
};

/**
 * What a viewer may see of dreamer data is decided here, and only here
 * (D50). The sessions it comes from are the team's already, so how many
 * people an item rests on decides where a change may go (the sink), not who
 * may read it.
 *
 * - A record is visible to the person whose session it is, and to a dreamer
 *   admin (`ARCHESTRA_DREAMER_ADMIN`); the service anonymizes other people's
 *   names for the admin.
 * - Every insight, proposal and lesson of the organization, with all its
 *   entries, is visible to everyone in it. Lessons are read only inside a
 *   proposal.
 * - A proposal's citations are read as written (the snapshot), less the
 *   pieces withdrawn since; one not snapshotted yet reads them from its
 *   links, as the snapshot would.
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
    if (owner === "mine") {
      return and(insightCites(viewer.userId), not(insightTeam()));
    }
    return insightCites(owner);
  },

  /** A row of the proposals table that the owner filter keeps. */
  proposalOwner(
    viewer: DreamerViewer,
    owner?: DreamerOwnerFilter,
  ): SQL | undefined {
    if (owner === undefined) return undefined;
    if (owner === "shared")
      return eq(schema.dreamerProposalsTable.scope, "team");
    if (owner === "mine") {
      return and(
        proposalCites(viewer.userId),
        eq(schema.dreamerProposalsTable.scope, "personal"),
      );
    }
    return proposalCites(owner);
  },

  /** A row of the insights table the viewer may see. */
  insight(viewer: DreamerViewer): SQL {
    return eq(
      schema.dreamerInsightsTable.organizationId,
      viewer.organizationId,
    );
  },

  /** A row of the proposals table the viewer may see. */
  proposal(viewer: DreamerViewer): SQL {
    return eq(
      schema.dreamerProposalsTable.organizationId,
      viewer.organizationId,
    );
  },
};

/**
 * Whether the insights row is a team insight: its entries come from at least
 * the organization's `teamPeople` threshold of people, enough for a change
 * to a repository.
 */
export function insightTeam(): SQL<boolean> {
  return sql<boolean>`(${insightPeopleCount()} >= ${teamPeople(
    qualified(schema.dreamerInsightsTable.organizationId),
  )})`;
}

/** Whether one of the insights row's entries is the person's. */
function insightCites(userId: string): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from ${schema.dreamerRecordsTable} orr
    where orr.id in (${insightRecordIds(qualified(schema.dreamerInsightsTable.id))})
      and orr.user_id = ${userId}
  )`;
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
 * `promptHashes` and `intentPrompts`, as a snapshot keeps them
 * (`DreamerPieceSnapshot`).
 */
export function proposalPieces(
  options: { promptHashes?: boolean; intentPrompts?: boolean } = {},
): SQL<DreamerPieceSnapshot[]> {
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
    from ${schema.dreamerInsightEntriesTable} tie
    join ${schema.dreamerRecordsTable} tr on tr.id = tie.record_id
    where tie.insight_id = ${qualified(schema.dreamerInsightsTable.id)}
  )`;
}

/** How many people the entries of the insights row come from. */
export function insightPeopleCount(): SQL<number> {
  return peopleCount(
    insightRecordIds(qualified(schema.dreamerInsightsTable.id)),
  );
}

/** How many people the proposals row's live citations come from. */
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
 * The organization's `teamPeople` threshold, read as at least
 * `MIN_TEAM_PEOPLE`, as settings an older version stored may hold less.
 */
function teamPeople(organizationId: SQL): SQL<number> {
  return sql<number>`greatest(${MIN_TEAM_PEOPLE}, coalesce(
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
      pce.e ->> 'pieceKey' as piece_key, pce.e -> 'promptHashes' as prompt_hashes,
      pce.e -> 'intentPrompts' as intent_prompts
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
      to_jsonb(plr.prompt_hashes), null::jsonb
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
