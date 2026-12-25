import {
  type NocturneChangeKind,
  type NocturneHandoffOwner,
  NocturneHandoffSchema,
  type NocturneProposalBody,
  NocturneProposalBodySchema,
  type NocturneScope,
} from "@archestra/shared/nocturne";
import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import db, { schema } from "@/database";
import type { NocturnePieceRef, NocturnePieceSnapshot } from "@/types/nocturne";
import {
  type NocturneOwnerFilter,
  type NocturneViewer,
  nocturneVisibility,
  proposalCanonicalRepo,
  proposalCitesPiece,
  proposalPeople,
  proposalPieces,
  qualified,
} from "./nocturne-visibility";

type ProposalRow = typeof schema.nocturneProposalsTable.$inferSelect;
type LabelRow = typeof schema.nocturneLabelsTable.$inferSelect;
type ApplyRow = typeof schema.nocturneAppliesTable.$inferSelect;

/** A proposal with what people decided on it. */
export type NocturneDecidedProposal = Pick<
  ProposalRow,
  "id" | "runId" | "createdAt"
> & {
  insightIds: string[];
  change: Pick<
    ProposalRow,
    "changeKind" | "scope" | "repo" | "target" | "body" | "citations"
  >;
  rating: Pick<LabelRow, "label" | "feedback"> | null;
  apply: Pick<ApplyRow, "state" | "sink" | "ref"> | null;
};

class NocturneProposalModel {
  /**
   * The proposals of the run (or of every run). With an insight, those made
   * from it; with ids, those of them.
   */
  static async findAll(params: {
    viewer: NocturneViewer;
    runId?: string;
    insightId?: string;
    ids?: string[];
    owner?: NocturneOwnerFilter;
  }) {
    const rows = await db
      .select(proposalColumns())
      .from(schema.nocturneProposalsTable)
      .where(
        and(
          nocturneVisibility.proposal(params.viewer),
          nocturneVisibility.proposalOwner(params.viewer, params.owner),
          params.runId === undefined
            ? undefined
            : eq(schema.nocturneProposalsTable.runId, params.runId),
          params.ids === undefined
            ? undefined
            : inArray(schema.nocturneProposalsTable.id, params.ids),
          params.insightId === undefined
            ? undefined
            : sql`exists (
                select 1 from ${schema.nocturneProposalInsightsTable} fpi
                where fpi.proposal_id = ${qualified(schema.nocturneProposalsTable.id)}
                  and fpi.insight_id = ${params.insightId}
              )`,
        ),
      )
      .orderBy(
        asc(schema.nocturneProposalsTable.createdAt),
        asc(schema.nocturneProposalsTable.id),
      );
    return rows.map((row) => asRead(params.viewer, row));
  }

  /**
   * What the run has proposed so far, whoever may see it: for the run
   * itself, which must show each only to whom it reaches.
   */
  static async findStoredByRun(runId: string) {
    const table = schema.nocturneProposalsTable;
    return db
      .select(storedColumns())
      .from(table)
      .where(eq(table.runId, runId))
      .orderBy(asc(table.createdAt), asc(table.id));
  }

  /**
   * Every proposal the organization's runs published, those of a run still
   * going or that failed since too, as only what tells
   * whether a newer one supersedes it: its run's number, its intent and
   * fingerprint, and its live citations' one canonical repo, pieces and
   * people. The owner filter does not narrow the rows (a proposal the filter
   * leaves out still supersedes); `ownerKept` says whether it keeps each.
   */
  static async findPublished(params: {
    viewer: NocturneViewer;
    owner?: NocturneOwnerFilter;
  }) {
    const table = schema.nocturneProposalsTable;
    const runs = schema.nocturneRunsTable;
    const rows = await db
      .select({
        ...identityColumns(),
        ownerKept: sql<boolean>`coalesce(${
          nocturneVisibility.proposalOwner(params.viewer, params.owner) ??
          sql`true`
        }, false)`,
      })
      .from(table)
      .innerJoin(runs, eq(runs.id, table.runId))
      .where(nocturneVisibility.proposal(params.viewer))
      .orderBy(asc(table.createdAt), asc(table.id));
    return rows.map(({ id, ownerKept, ...identity }) => ({
      id,
      ownerKept,
      identity: identity satisfies NocturneProposalIdentity,
    }));
  }

  /**
   * Every proposal of the organization's runs, whoever may see it, as what
   * tells which a newer one supersedes: for a run, which must show each only
   * to whom it reaches.
   */
  static async findIdentities(organizationId: string) {
    const table = schema.nocturneProposalsTable;
    const runs = schema.nocturneRunsTable;
    const rows = await db
      .select({ ...identityColumns(), runId: table.runId })
      .from(table)
      .innerJoin(runs, eq(runs.id, table.runId))
      .where(eq(table.organizationId, organizationId))
      .orderBy(asc(table.createdAt), asc(table.id));
    return rows.map(({ id, runId, ...identity }) => ({
      id,
      runId,
      identity: identity satisfies NocturneProposalIdentity,
    }));
  }

  /** These proposals as they are stored, whoever may see them (`findIdentities`). */
  static async findStoredByIds(ids: string[]) {
    if (ids.length === 0) return [];
    const table = schema.nocturneProposalsTable;
    return db
      .select({
        id: table.id,
        withdrawn: table.withdrawn,
        ...storedColumns(),
      })
      .from(table)
      .where(inArray(table.id, ids))
      .orderBy(asc(table.createdAt), asc(table.id));
  }

  /**
   * The proposals people rated or applied, or of `ids` those they did,
   * whoever may see them (`findIdentities`).
   */
  static async findDecided(
    organizationId: string,
    ids?: string[],
  ): Promise<NocturneDecidedProposal[]> {
    if (ids?.length === 0) return [];
    const table = schema.nocturneProposalsTable;
    const labels = schema.nocturneLabelsTable;
    const applies = schema.nocturneAppliesTable;
    const { insightIds } = identityColumns();
    return db
      .select({
        id: table.id,
        runId: table.runId,
        createdAt: table.createdAt,
        insightIds,
        change: storedColumns(),
        rating: { label: labels.label, feedback: labels.feedback },
        apply: { state: applies.state, sink: applies.sink, ref: applies.ref },
      })
      .from(table)
      .leftJoin(
        labels,
        and(
          eq(labels.organizationId, table.organizationId),
          eq(labels.targetType, "proposal"),
          eq(labels.targetId, table.id),
        ),
      )
      .leftJoin(applies, eq(applies.proposalId, table.id))
      .where(
        and(
          eq(table.organizationId, organizationId),
          ids ? inArray(table.id, ids) : undefined,
          or(isNotNull(labels.id), isNotNull(applies.id)),
        ),
      )
      .orderBy(asc(table.createdAt), asc(table.id));
  }

  /** The pieces the live citations of each of these proposals name, by its id. */
  static async findPieces(
    organizationId: string,
    ids: string[],
  ): Promise<Map<string, NocturnePieceRef[]>> {
    if (ids.length === 0) return new Map();
    const table = schema.nocturneProposalsTable;
    const rows = await db
      .select({ id: table.id, pieces: proposalPieces() })
      .from(table)
      .where(
        and(eq(table.organizationId, organizationId), inArray(table.id, ids)),
      );
    return new Map(rows.map(({ id, pieces }) => [id, pieces]));
  }

  /** The proposal, when it is of the viewer's organization. */
  static async findById(params: { viewer: NocturneViewer; id: string }) {
    const [proposal] = await db
      .select(proposalColumns())
      .from(schema.nocturneProposalsTable)
      .where(
        and(
          eq(schema.nocturneProposalsTable.id, params.id),
          nocturneVisibility.proposal(params.viewer),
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
    const proposals = schema.nocturneProposalsTable;
    const links = schema.nocturneProposalInsightsTable;
    const entries = schema.nocturneInsightEntriesTable;
    const records = schema.nocturneRecordsTable;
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
    const links = schema.nocturneProposalInsightsTable;
    const rows = await db
      .select({ insightId: links.insightId })
      .from(links)
      .where(eq(links.proposalId, proposalId));
    return rows.map((row) => row.insightId);
  }
}

export default NocturneProposalModel;

/** What tells whether two proposals of different runs propose the same. */
export type NocturneProposalIdentity = {
  runSeq: number;
  changeKind: NocturneChangeKind;
  /** Whom a handoff is for: a handoff for someone else is another intent. */
  recipient: NocturneHandoffOwner | null;
  scope: NocturneScope;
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
  pieces: NocturnePieceSnapshot[];
  /** The insights it was made from. */
  insightIds: string[];
  /** A later run found that it no longer helps. */
  withdrawn: boolean;
  /** The last run that found it still needed, if any did. */
  stoodRunSeq: number | null;
  /** A person rated or applied it: no run hides it for its insights. */
  settled: boolean;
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
    body: NocturneProposalBody;
  },
>(
  viewer: NocturneViewer,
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
const StoredHandoffSchema = NocturneHandoffSchema.extend({
  done_condition: z.string().nullable().default(null),
}).nullable();

/**
 * A body without `budget_tokens` (null is no limit) was made before budgets
 * were in tokens, or
 * published by a run that curated before: whatever it counted, its budget and
 * fit read as unknown, never as tokens. Zod drops the fields it counted them in.
 */
const LegacyBodySchema = NocturneProposalBodySchema.omit({
  budget_tokens: true,
  fit: true,
  additional_files: true,
})
  .extend({
    handoff: StoredHandoffSchema,
    budget_tokens: z.undefined().optional(),
    additional_files: z.array(
      NocturneProposalBodySchema.shape.additional_files.element.omit({
        fit: true,
      }),
    ),
  })
  .transform(({ additional_files, ...body }): NocturneProposalBody => ({
    ...body,
    budget_tokens: null,
    fit: null,
    additional_files: additional_files.map((file) => ({
      ...file,
      fit: null,
    })),
  }));

const StoredBodySchema = z.union([
  NocturneProposalBodySchema.extend({ handoff: StoredHandoffSchema }),
  LegacyBodySchema,
]);

function storedColumns() {
  const table = schema.nocturneProposalsTable;
  return {
    changeKind: table.changeKind,
    scope: table.scope,
    repo: table.repo,
    target: table.target,
    body: table.body,
    citations: table.citations,
  };
}

/** `NocturneProposalIdentity` of a proposals row joined with its run, and its id. */
function identityColumns() {
  const table = schema.nocturneProposalsTable;
  const id = qualified(table.id);
  return {
    id: table.id,
    runSeq: schema.nocturneRunsTable.seq,
    changeKind: table.changeKind,
    recipient: sql<NocturneHandoffOwner | null>`${table.body} -> 'handoff' ->> 'owner'`,
    scope: table.scope,
    canonicalRepo: proposalCanonicalRepo(),
    citedPeople: proposalPeople(),
    intentKey: table.intentKey,
    fingerprint: table.fingerprint,
    issueKeyed: sql<boolean>`(${table.body} -> 'handoff' ->> 'done_condition') is not null`,
    pieces: proposalPieces({ intentPrompts: true }),
    insightIds: sql<string[]>`array(
      select fii.insight_id::text from ${schema.nocturneProposalInsightsTable} fii
      where fii.proposal_id = ${id} order by 1
    )`,
    withdrawn: sql<boolean>`${table.withdrawn} is not null`,
    stoodRunSeq: table.stoodRunSeq,
    settled: sql<boolean>`(exists (
      select 1 from ${schema.nocturneLabelsTable} fil
      where fil.organization_id = ${qualified(table.organizationId)}
        and fil.target_type = 'proposal' and fil.target_id = ${id}
    ) or exists (
      select 1 from ${schema.nocturneAppliesTable} fia
      where fia.proposal_id = ${id} and fia.state <> 'failed'
    ))`,
  };
}

function proposalColumns() {
  const table = schema.nocturneProposalsTable;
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
