import { and, asc, eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import type {
  DreamerChangeKind,
  DreamerPieceRef,
  DreamerProposalBody,
  DreamerScope,
} from "@/types/dreamer";
import {
  type DreamerOwnerFilter,
  type DreamerViewer,
  dreamerVisibility,
  proposalCanonicalRepo,
  proposalOneRepo,
  proposalPeople,
  proposalPeopleCount,
  proposalPieces,
  proposalTeam,
  qualified,
} from "./dreamer-visibility";

class DreamerProposalModel {
  /**
   * The proposals of the run (or of every run) the viewer may see. With an
   * insight, those made from it: a lesson of theirs came from it.
   */
  static async findAll(params: {
    viewer: DreamerViewer;
    runId?: string;
    insightId?: string;
    owner?: DreamerOwnerFilter;
  }) {
    const rows = await db
      .select(proposalColumns())
      .from(schema.dreamerProposalsTable)
      .where(
        and(
          dreamerVisibility.proposal(params.viewer),
          dreamerVisibility.proposalOwner(params.viewer, params.owner),
          params.runId === undefined
            ? undefined
            : eq(schema.dreamerProposalsTable.runId, params.runId),
          params.insightId === undefined
            ? undefined
            : sql`exists (
                select 1 from ${schema.dreamerProposalLessonsTable} fpl
                join ${schema.dreamerLessonInsightsTable} fli on fli.lesson_id = fpl.lesson_id
                where fpl.proposal_id = ${qualified(schema.dreamerProposalsTable.id)}
                  and fli.insight_id = ${params.insightId}
              )`,
        ),
      )
      .orderBy(
        asc(schema.dreamerProposalsTable.createdAt),
        asc(schema.dreamerProposalsTable.id),
      );
    return rows.map(asRead);
  }

  /**
   * Every proposal of the organization's finished runs the viewer may see,
   * with what tells whether a newer one supersedes it: its run's number, its
   * intent and fingerprint, and its live citations' one canonical repo,
   * pieces and people. The owner filter does not narrow the rows (a proposal
   * the filter leaves out still supersedes); `ownerKept` says whether it
   * keeps each.
   */
  static async findOfFinishedRuns(params: {
    viewer: DreamerViewer;
    owner?: DreamerOwnerFilter;
  }) {
    const table = schema.dreamerProposalsTable;
    const runs = schema.dreamerRunsTable;
    const rows = await db
      .select({
        ...proposalColumns(),
        runSeq: runs.seq,
        intentKey: table.intentKey,
        fingerprint: table.fingerprint,
        canonicalRepo: proposalCanonicalRepo(),
        pieces: proposalPieces(),
        citedPeople: proposalPeople(),
        ownerKept: sql<boolean>`coalesce(${
          dreamerVisibility.proposalOwner(params.viewer, params.owner) ??
          sql`true`
        }, false)`,
      })
      .from(table)
      .innerJoin(runs, eq(runs.id, table.runId))
      .where(
        and(dreamerVisibility.proposal(params.viewer), eq(runs.status, "done")),
      )
      .orderBy(asc(table.createdAt), asc(table.id));
    return rows.map(
      ({
        runSeq,
        intentKey,
        fingerprint,
        canonicalRepo,
        pieces,
        citedPeople,
        ownerKept,
        ...row
      }) => {
        const proposal = asRead(row);
        const identity: DreamerProposalIdentity = {
          runSeq,
          changeKind: proposal.changeKind,
          scope: proposal.scope,
          canonicalRepo,
          citedPeople,
          intentKey,
          fingerprint,
          pieces,
        };
        return { proposal, identity, ownerKept };
      },
    );
  }

  /** The proposal, when the viewer may see it. */
  static async findById(params: { viewer: DreamerViewer; id: string }) {
    const [proposal] = await db
      .select(proposalColumns())
      .from(schema.dreamerProposalsTable)
      .where(
        and(
          eq(schema.dreamerProposalsTable.id, params.id),
          dreamerVisibility.proposal(params.viewer),
        ),
      )
      .limit(1);
    return proposal ? asRead(proposal) : null;
  }
}

export default DreamerProposalModel;

/** What tells whether two proposals of different runs propose the same. */
export type DreamerProposalIdentity = {
  runSeq: number;
  changeKind: DreamerChangeKind;
  /** As it is read now. */
  scope: DreamerScope;
  /** The one canonical repo its live citations bind to, or null. */
  canonicalRepo: string | null;
  /** The people its live citations come from, sorted. */
  citedPeople: string[];
  intentKey: string | null;
  fingerprint: string | null;
  /** Its live citations' pieces, sorted. */
  pieces: DreamerPieceRef[];
};

// === internal ===

/**
 * A proposal as it is read: its scope is its audience now (see
 * `dreamerVisibility`), its repo only when all its citations bind to one,
 * and its body says that scope and holds no entry ids of the people it
 * cites.
 */
function asRead<
  T extends {
    scope: DreamerScope;
    repo: string | null;
    oneRepo: boolean;
    body: DreamerProposalBody;
  },
>({ oneRepo, ...row }: T): Omit<T, "oneRepo"> {
  const { cases: _, ...body } = row.body;
  const to = body.to;
  return {
    ...row,
    repo: oneRepo ? row.repo : null,
    body:
      typeof to === "object" && to !== null && !Array.isArray(to)
        ? { ...body, to: { ...to, scope: row.scope } }
        : body,
  };
}

function proposalColumns() {
  const table = schema.dreamerProposalsTable;
  return {
    id: table.id,
    runId: table.runId,
    changeKind: table.changeKind,
    scope: sql<DreamerScope>`case when ${proposalTeam()} then 'team' else 'personal' end`,
    repo: table.repo,
    oneRepo: proposalOneRepo(),
    target: table.target,
    body: table.body,
    sessionsN: table.sessionsN,
    sessionsM: table.sessionsM,
    peopleCount: proposalPeopleCount(),
    lessonIds: sql<string[]>`coalesce((
      select json_agg(pl.lesson_id order by pl.lesson_id)
      from ${schema.dreamerProposalLessonsTable} pl
      where pl.proposal_id = ${qualified(table.id)}
    ), '[]'::json)`,
  };
}
