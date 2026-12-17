import { and, desc, eq, type SQL, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import type {
  DreamerChangeKind,
  DreamerLabelTarget,
  DreamerPieceRef,
  DreamerScope,
} from "@/types/dreamer";
import { type DreamerPieceId, proposalRecordIds } from "./dreamer-evidence";
import { insightTeam, proposalTeam } from "./dreamer-visibility";

/**
 * What people said `bad` to, for the Curator of one (scope, canonical repo).
 * It is the organization's, never one person's: everyone's dismissals in that
 * scope count. A label from before labels kept their item's scope is left
 * out: where it belongs is unknown.
 *
 * The text of a rejection (the item's and the reason) reaches the Curator's
 * agent, whose proposal others read: in the `team` scope it is kept only
 * while its item is still the team's now (`insightTeam`, `proposalTeam`),
 * not as it was when labeled. An item that became personal (its evidence was
 * withdrawn) or is gone gives none; its dismissal, which carries pieces
 * only, still counts.
 */
export const dreamerFeedback = {
  async forCuratorScope(params: {
    organizationId: string;
    scope: DreamerScope;
    canonicalRepo: string | null;
    /** How many rejected edits to keep, the newest first. */
    limit?: number;
  }): Promise<DreamerCuratorFeedback> {
    const labels = schema.dreamerLabelsTable;
    const proposals = schema.dreamerProposalsTable;
    const insights = schema.dreamerInsightsTable;
    // A legacy label (scope null) matches no scope.
    const inScope = and(
      eq(labels.organizationId, params.organizationId),
      eq(labels.label, "bad"),
      eq(labels.scope, params.scope),
      sameRepo(labels.canonicalRepo, params.canonicalRepo),
    );
    const rows = await db
      .select({
        targetType: labels.targetType,
        targetId: labels.targetId,
        feedback: labels.feedback,
        pieces: labels.pieces,
        labeledAt: labels.updatedAt,
        changeKind: proposals.changeKind,
        proposalTarget: proposals.target,
        insightWhat: insights.what,
        targetTeam: sql<boolean>`coalesce(case ${labels.targetType}
          when 'insight' then ${insights.id} is not null and ${insightTeam()}
          when 'proposal' then ${proposals.id} is not null and ${proposalTeam()}
        end, false)`,
        recordIds: sql<string[]>`coalesce(case ${labels.targetType}
          when 'insight' then (
            select array_agg(distinct fie.record_id::text order by fie.record_id::text)
            from ${schema.dreamerInsightEntriesTable} fie
            where fie.insight_id = ${insights.id})
          when 'proposal' then (
            select array_agg(distinct fpr.record_id::text order by fpr.record_id::text)
            from (
              ${proposalRecordIds(sql`${proposals.id}`)}
              union
              select fcr.id from ${schema.dreamerRecordsTable} fcr
              join jsonb_array_elements(case when jsonb_typeof(${proposals.citations}) = 'array'
                then ${proposals.citations} else '[]'::jsonb end) fce(e)
                on fcr.organization_id = ${proposals.organizationId}
                and fcr.user_id = fce.e ->> 'userId'
                and fcr.session_id = fce.e ->> 'pieceKey'
            ) fpr(record_id))
        end, '{}'::text[])`,
      })
      .from(labels)
      .leftJoin(
        proposals,
        and(
          eq(labels.targetType, "proposal"),
          eq(proposals.id, labels.targetId),
          eq(proposals.organizationId, labels.organizationId),
        ),
      )
      .leftJoin(
        insights,
        and(
          eq(labels.targetType, "insight"),
          eq(insights.id, labels.targetId),
          eq(insights.organizationId, labels.organizationId),
        ),
      )
      .where(inScope)
      .orderBy(desc(labels.updatedAt), desc(labels.id));

    return {
      dismissed: rows.flatMap((row) =>
        row.pieces && row.pieces.length > 0
          ? [
              {
                targetType: row.targetType,
                targetId: row.targetId,
                changeKind: row.changeKind,
                target: row.proposalTarget,
                pieces: refsOf(row.pieces),
              },
            ]
          : [],
      ),
      rejected: rows
        .filter((row) => params.scope !== "team" || row.targetTeam)
        .slice(0, params.limit ?? REJECTED_EDITS_LIMIT)
        .map((row) => ({
          targetType: row.targetType,
          targetId: row.targetId,
          changeKind: row.changeKind,
          target: row.proposalTarget ?? row.insightWhat,
          feedback: row.feedback,
          pieces: refsOf(row.pieces ?? []),
          recordIds: row.recordIds,
          labeledAt: row.labeledAt,
        })),
    };
  },

  /**
   * Whether the organization already has a proposal of this scope with this
   * fingerprint, pending, accepted or dismissed: an exact repeat of it is not
   * proposed again.
   */
  async hasFingerprint(params: {
    organizationId: string;
    scope: DreamerScope;
    fingerprint: string;
  }): Promise<boolean> {
    const proposals = schema.dreamerProposalsTable;
    const [found] = await db
      .select({ id: proposals.id })
      .from(proposals)
      .where(
        and(
          eq(proposals.organizationId, params.organizationId),
          eq(proposals.scope, params.scope),
          eq(proposals.fingerprint, params.fingerprint),
        ),
      )
      .limit(1);
    return found !== undefined;
  },
};

/** A dismissed insight or proposal, by the pieces it cited. */
export type DreamerDismissedIntent = {
  targetType: DreamerLabelTarget;
  targetId: string;
  /** The dismissed proposal's kind; null for an insight or a proposal since deleted. */
  changeKind: DreamerChangeKind | null;
  /** The dismissed proposal's destination path; null as `changeKind` is. */
  target: string | null;
  pieces: DreamerPieceRef[];
};

/** Why people rejected an item: fed back so the Curator does not repeat it. */
export type DreamerRejectedEdit = {
  targetType: DreamerLabelTarget;
  targetId: string;
  changeKind: DreamerChangeKind | null;
  /** The proposal's target, or the insight's text; null once the item is gone. */
  target: string | null;
  feedback: string;
  /** The pieces the item cited when it was labeled; none for a legacy label. */
  pieces: DreamerPieceRef[];
  /**
   * The records the item rests on now (an insight's entries', a proposal's
   * links' and citations'): a Curator that read the item's text quotes
   * them, so taking one back reaches it.
   */
  recordIds: string[];
  labeledAt: Date;
};

export type DreamerCuratorFeedback = {
  /** Every dismissal of the scope that cites pieces. */
  dismissed: DreamerDismissedIntent[];
  /** The newest rejections of the scope (all with `limit` Infinity), the newest first. */
  rejected: DreamerRejectedEdit[];
};

/**
 * Whether two items mean the same: they cite mostly the same pieces (Jaccard
 * at least one half). Items that cite nothing are never the same.
 */
export function sameIntentByPieces(
  a: readonly DreamerPieceId[],
  b: readonly DreamerPieceId[],
): boolean {
  const left = new Set(a);
  const right = new Set(b);
  const shared = [...left].filter((key) => right.has(key)).length;
  const union = left.size + right.size - shared;
  return union > 0 && shared / union >= SAME_INTENT_JACCARD;
}

// === internal ===

const SAME_INTENT_JACCARD = 0.5;
const REJECTED_EDITS_LIMIT = 20;

/**
 * The pieces by their person and key alone: the prompt hashes a label keeps
 * are for retraction (`dreamerEvidence.retract`), not for the Curator.
 */
function refsOf(pieces: DreamerPieceRef[]): DreamerPieceRef[] {
  return pieces.map(({ userId, pieceKey }) => ({ userId, pieceKey }));
}

function sameRepo(
  column: typeof schema.dreamerLabelsTable.canonicalRepo,
  repo: string | null,
): SQL {
  return repo === null ? sql`${column} is null` : eq(column, repo);
}
