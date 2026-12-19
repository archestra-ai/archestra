import {
  type DreamerChangeKind,
  type DreamerHandoffOwner,
  DreamerHandoffSchema,
  type DreamerProposalBody,
  DreamerProposalBodySchema,
  type DreamerScope,
} from "@archestra/shared/dreamer";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import db, { schema } from "@/database";
import type { DreamerPieceSnapshot } from "@/types/dreamer";
import {
  type DreamerOwnerFilter,
  type DreamerViewer,
  dreamerVisibility,
  proposalCanonicalRepo,
  proposalCitesPiece,
  proposalPeople,
  proposalPieces,
  qualified,
} from "./dreamer-visibility";

class DreamerProposalModel {
  /**
   * The proposals of the run (or of every run). With an insight, those made
   * from it; with ids, those of them.
   */
  static async findAll(params: {
    viewer: DreamerViewer;
    runId?: string;
    insightId?: string;
    ids?: string[];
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
          params.ids === undefined
            ? undefined
            : inArray(schema.dreamerProposalsTable.id, params.ids),
          params.insightId === undefined
            ? undefined
            : sql`exists (
                select 1 from ${schema.dreamerProposalInsightsTable} fpi
                where fpi.proposal_id = ${qualified(schema.dreamerProposalsTable.id)}
                  and fpi.insight_id = ${params.insightId}
              )`,
        ),
      )
      .orderBy(
        asc(schema.dreamerProposalsTable.createdAt),
        asc(schema.dreamerProposalsTable.id),
      );
    return rows.map((row) => asRead(params.viewer, row));
  }

  /**
   * Every proposal of the organization's finished runs, as only what tells
   * whether a newer one supersedes it: its run's number, its intent and
   * fingerprint, and its live citations' one canonical repo, pieces and
   * people. The owner filter does not narrow the rows (a proposal the filter
   * leaves out still supersedes); `ownerKept` says whether it keeps each.
   */
  static async findOfFinishedRuns(params: {
    viewer: DreamerViewer;
    owner?: DreamerOwnerFilter;
  }) {
    const table = schema.dreamerProposalsTable;
    const runs = schema.dreamerRunsTable;
    const rows = await db
      .select({
        id: table.id,
        runId: table.runId,
        runSeq: runs.seq,
        changeKind: table.changeKind,
        recipient: sql<DreamerHandoffOwner | null>`${table.body} -> 'handoff' ->> 'owner'`,
        scope: table.scope,
        canonicalRepo: proposalCanonicalRepo(),
        citedPeople: proposalPeople(),
        intentKey: table.intentKey,
        fingerprint: table.fingerprint,
        issueKeyed: sql<boolean>`(${table.body} -> 'handoff' ->> 'done_condition') is not null`,
        pieces: proposalPieces({ intentPrompts: true }),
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
    return rows.map(({ id, runId, ownerKept, ...identity }) => ({
      id,
      runId,
      ownerKept,
      identity: identity satisfies DreamerProposalIdentity,
    }));
  }

  /** The proposal, when it is of the viewer's organization. */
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
    return proposal ? asRead(params.viewer, proposal) : null;
  }

  /**
   * The entries of the insights the proposal was made from whose pieces its
   * live citations name, each with its insight; the proposal is one the
   * viewer may see.
   */
  static async findCitedInsightEntries(proposalId: string) {
    const proposals = schema.dreamerProposalsTable;
    const links = schema.dreamerProposalInsightsTable;
    const entries = schema.dreamerInsightEntriesTable;
    const records = schema.dreamerRecordsTable;
    return db
      .select({
        insightId: entries.insightId,
        recordId: entries.recordId,
        entryId: entries.entryId,
      })
      .from(proposals)
      .innerJoin(links, eq(links.proposalId, proposals.id))
      .innerJoin(entries, eq(entries.insightId, links.insightId))
      .innerJoin(records, eq(records.id, entries.recordId))
      .where(
        and(
          eq(proposals.id, proposalId),
          eq(records.organizationId, proposals.organizationId),
          proposalCitesPiece({
            userId: records.userId,
            pieceKey: records.sessionId,
          }),
        ),
      )
      .orderBy(
        asc(entries.createdAt),
        asc(entries.recordId),
        asc(entries.entryId),
      );
  }

  /** The insights the proposal was made from. */
  static async findInsightIds(proposalId: string): Promise<string[]> {
    const links = schema.dreamerProposalInsightsTable;
    const rows = await db
      .select({ insightId: links.insightId })
      .from(links)
      .where(eq(links.proposalId, proposalId));
    return rows.map((row) => row.insightId);
  }
}

export default DreamerProposalModel;

/** What tells whether two proposals of different runs propose the same. */
export type DreamerProposalIdentity = {
  runSeq: number;
  changeKind: DreamerChangeKind;
  /** Whom a handoff is for: a handoff for someone else is another intent. */
  recipient: DreamerHandoffOwner | null;
  scope: DreamerScope;
  /** The one canonical repo its live citations bind to, or null. */
  canonicalRepo: string | null;
  /** The people its live citations come from, sorted. */
  citedPeople: string[];
  intentKey: string | null;
  fingerprint: string | null;
  /**
   * A handoff whose intent key is its issue: one with a done condition. One
   * stored before has a topic key only.
   */
  issueKeyed: boolean;
  /** Its live citations' pieces, sorted, with the prompts behind them. */
  pieces: DreamerPieceSnapshot[];
};

// === internal ===

/**
 * A proposal as the viewer reads it: its body checked, its repo only when
 * all its live citations bind to one, and how many people they come from
 * and whether the viewer is one.
 */
function asRead<
  T extends {
    repo: string | null;
    canonicalRepo: string | null;
    citedPeople: string[];
    body: DreamerProposalBody;
  },
>(
  viewer: DreamerViewer,
  { canonicalRepo, citedPeople, ...row }: T,
): Omit<T, "canonicalRepo" | "citedPeople"> & {
  peopleCount: number;
  fromViewer: boolean;
} {
  return {
    ...row,
    repo: canonicalRepo === null ? null : row.repo,
    body: StoredBodySchema.parse(row.body),
    peopleCount: citedPeople.length,
    fromViewer: citedPeople.includes(viewer.userId),
  };
}

/**
 * A handoff brief made before briefs had a done condition reads with none.
 * Handoffs for one person alone were made then too; they parse as any other.
 */
const StoredHandoffSchema = DreamerHandoffSchema.extend({
  done_condition: z.string().nullable().default(null),
}).nullable();

/**
 * A body without `budget_tokens` was made before budgets were in tokens, or
 * published by a run that curated before: whatever it counted, its budget and
 * fit read as unknown, never as tokens. Zod drops the fields it counted them in.
 */
const LegacyBodySchema = DreamerProposalBodySchema.omit({
  budget_tokens: true,
  fit: true,
  additional_files: true,
})
  .extend({
    handoff: StoredHandoffSchema,
    budget_tokens: z.undefined().optional(),
    additional_files: z.array(
      DreamerProposalBodySchema.shape.additional_files.element.omit({
        fit: true,
      }),
    ),
  })
  .transform(({ additional_files, ...body }): DreamerProposalBody => ({
    ...body,
    budget_tokens: null,
    fit: null,
    additional_files: additional_files.map((file) => ({
      ...file,
      fit: null,
    })),
  }));

const StoredBodySchema = z.union([
  DreamerProposalBodySchema.extend({ handoff: StoredHandoffSchema }),
  LegacyBodySchema,
]);

function proposalColumns() {
  const table = schema.dreamerProposalsTable;
  return {
    id: table.id,
    runId: table.runId,
    changeKind: table.changeKind,
    scope: table.scope,
    repo: table.repo,
    canonicalRepo: proposalCanonicalRepo(),
    citedPeople: proposalPeople(),
    target: table.target,
    body: table.body,
    supportPieces: table.sessionsN,
    corpusPieces: table.sessionsM,
  };
}
