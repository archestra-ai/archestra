import type {
  NocturneChangeKind,
  NocturneLabelTarget,
  NocturneScope,
} from "@archestra/shared/nocturne";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import type {
  NocturnePieceRef,
  NocturnePieceSnapshot,
  NocturnePromptHash,
} from "@/types/nocturne";
import type { NocturnePieceId } from "./nocturne-evidence";
import { proposalRecordIds } from "./nocturne-visibility";

/**
 * What people said `bad` to on one canonical repo (or on none), for the
 * Curator: the organization's, never one person's. A label whose item was
 * gone when it was set is left out: where it belongs is unknown.
 */
export const nocturneFeedback = {
  async forCuratorScope(params: {
    organizationId: string;
    canonicalRepo: string | null;
    /** How many rejected edits to keep, the newest first. */
    limit?: number;
  }): Promise<NocturneCuratorFeedback> {
    const labels = schema.nocturneLabelsTable;
    const proposals = schema.nocturneProposalsTable;
    const insights = schema.nocturneInsightsTable;
    const rows = await db
      .select({
        targetType: labels.targetType,
        targetId: labels.targetId,
        feedback: labels.feedback,
        pieces: labels.pieces,
        labeledAt: labels.updatedAt,
        changeKind: proposals.changeKind,
        proposalTarget: proposals.target,
        proposalScope: proposals.scope,
        intentKey: proposals.intentKey,
        fingerprint: proposals.fingerprint,
        /** The other files of a dismissed multi-file setup. */
        additionalTargets: sql<string[]>`coalesce((
          select array_agg(f.e ->> 'path') from jsonb_array_elements(
            coalesce(${proposals.body} -> 'additional_files', '[]'::jsonb)) f(e)
        ), '{}'::text[])`,
        insightWhat: insights.what,
        recordIds: sql<string[]>`coalesce(case ${labels.targetType}
          when 'insight' then (
            select array_agg(distinct fie.record_id::text order by fie.record_id::text)
            from ${schema.nocturneInsightEntriesTable} fie
            where fie.insight_id = ${insights.id})
          when 'proposal' then ${proposalRecordIds()}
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
      .where(
        and(
          eq(labels.organizationId, params.organizationId),
          eq(labels.label, "bad"),
          params.canonicalRepo === null
            ? sql`${labels.canonicalRepo} is null`
            : eq(labels.canonicalRepo, params.canonicalRepo),
        ),
      )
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
                additionalTargets: row.additionalTargets,
                intentKey: row.intentKey,
                fingerprint: row.fingerprint,
                pieces: refsOf(row.pieces),
                prompts: intentPromptsOf(row.pieces),
              },
            ]
          : [],
      ),
      // A personal handoff's comment is about one person's own work: it may
      // keep the same handoff from coming back, but no curator reads it.
      rejected: rows
        .filter(
          (row) =>
            !(row.changeKind === "handoff" && row.proposalScope === "personal"),
        )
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
   * The canonical repos (null for none) on which the organization dismissed
   * a person's own handoff: such a dismissal holds for that person whatever
   * repository the next handoff's evidence comes from.
   */
  async personalHandoffDismissalRepos(
    organizationId: string,
  ): Promise<Array<string | null>> {
    const labels = schema.nocturneLabelsTable;
    const proposals = schema.nocturneProposalsTable;
    const rows = await db
      .selectDistinct({ canonicalRepo: labels.canonicalRepo })
      .from(labels)
      .innerJoin(
        proposals,
        and(
          eq(proposals.id, labels.targetId),
          eq(proposals.organizationId, labels.organizationId),
        ),
      )
      .where(
        and(
          eq(labels.organizationId, organizationId),
          eq(labels.label, "bad"),
          eq(labels.targetType, "proposal"),
          eq(proposals.changeKind, "handoff"),
          eq(proposals.scope, "personal"),
        ),
      );
    return rows.map((row) => row.canonicalRepo);
  },

  /**
   * Whether a finished run left a person's own handoff of this issue
   * pending, unlabeled. Its issue key is the person's, whatever repository
   * the evidence came from; the fingerprint is not.
   */
  async hasPendingPersonalHandoff(params: {
    organizationId: string;
    intentKey: string;
  }): Promise<boolean> {
    const proposals = schema.nocturneProposalsTable;
    const runs = schema.nocturneRunsTable;
    const labels = schema.nocturneLabelsTable;
    const [found] = await db
      .select({ id: proposals.id })
      .from(proposals)
      .innerJoin(runs, eq(runs.id, proposals.runId))
      .leftJoin(
        labels,
        and(
          eq(labels.organizationId, proposals.organizationId),
          eq(labels.targetType, "proposal"),
          eq(labels.targetId, proposals.id),
        ),
      )
      .where(
        and(
          eq(proposals.organizationId, params.organizationId),
          eq(proposals.changeKind, "handoff"),
          eq(proposals.scope, "personal"),
          eq(proposals.intentKey, params.intentKey),
          eq(runs.status, "done"),
          isNull(labels.id),
        ),
      )
      .limit(1);
    return found !== undefined;
  },

  /**
   * Whether the organization already has a proposal of this scope with this
   * fingerprint, pending, accepted or dismissed: an exact repeat of it is not
   * proposed again.
   */
  async hasFingerprint(params: {
    organizationId: string;
    scope: NocturneScope;
    fingerprint: string;
  }): Promise<boolean> {
    const proposals = schema.nocturneProposalsTable;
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
export type NocturneDismissedIntent = {
  targetType: NocturneLabelTarget;
  targetId: string;
  /** The dismissed proposal's kind; null for an insight or a proposal since deleted. */
  changeKind: NocturneChangeKind | null;
  /**
   * The dismissed proposal's destination path, or for a handoff its repo or
   * `personal`; null as `changeKind` is.
   */
  target: string | null;
  /** The other files of a dismissed multi-file setup. */
  additionalTargets: string[];
  /**
   * The dismissed proposal's intent key (a handoff's issue key) and
   * fingerprint: what a dismissed handoff holds by. Null as `changeKind` is.
   */
  intentKey: string | null;
  fingerprint: string | null;
  pieces: NocturnePieceRef[];
  /** The prompts behind the dismissed entries; null when unknown. */
  prompts: NocturneIntentPrompt[] | null;
};

/** Why people rejected an item: fed back so the Curator does not repeat it. */
export type NocturneRejectedEdit = {
  targetType: NocturneLabelTarget;
  targetId: string;
  changeKind: NocturneChangeKind | null;
  /** The proposal's target, or the insight's text; null once the item is gone. */
  target: string | null;
  feedback: string;
  /** The pieces the item cited when it was labeled. */
  pieces: NocturnePieceRef[];
  /**
   * The records the item rests on now (an insight's entries', a proposal's
   * links' and citations'): a Curator that read the item's text quotes
   * them, so taking one back reaches it.
   */
  recordIds: string[];
  labeledAt: Date;
};

export type NocturneCuratorFeedback = {
  /** Every dismissal on the repo that cites pieces. */
  dismissed: NocturneDismissedIntent[];
  /** The newest rejections on the repo (all with `limit` Infinity), the newest first. */
  rejected: NocturneRejectedEdit[];
};

/**
 * A prompt as `sameIntent` compares it: of its person. A prompt hash names
 * the session id, which two people may both upload, so their equal prompts
 * hash alike; owner-qualified piece ids keep them apart, and so must this.
 */
export type NocturneIntentPrompt = string & {
  readonly __brand: "NocturneIntentPrompt";
};

export function nocturneIntentPrompt(
  userId: string,
  hash: NocturnePromptHash,
): NocturneIntentPrompt {
  return `${userId}:${hash}` as NocturneIntentPrompt;
}

/** What an item rests on, as `sameIntent` compares it. */
export type NocturneIntentEvidence = {
  pieces: readonly NocturnePieceId[];
  /** The prompts behind its entries; null when a piece's are unknown. */
  prompts: readonly NocturneIntentPrompt[] | null;
};

/**
 * Whether two items mean the same (D25): they rest mostly on the same
 * prompts (Jaccard at least one half) when both know theirs, else on the
 * same pieces. One long session is one piece, but its tasks come from
 * different prompts. Items that rest on nothing are never the same. The
 * core's sink applies the same rule.
 */
export function sameIntent(
  a: NocturneIntentEvidence,
  b: NocturneIntentEvidence,
): boolean {
  return a.prompts !== null && b.prompts !== null
    ? mostlyShared(a.prompts, b.prompts)
    : mostlyShared(a.pieces, b.pieces);
}

/**
 * The prompts behind snapshots' entries: null unless every piece knows its
 * own, so a side is never compared on part of its evidence.
 */
export function intentPromptsOf(
  pieces: readonly NocturnePieceSnapshot[],
): NocturneIntentPrompt[] | null {
  if (pieces.length === 0) return null;
  const prompts = new Set<NocturneIntentPrompt>();
  for (const piece of pieces) {
    if (!piece.intentPrompts?.length) return null;
    for (const prompt of piece.intentPrompts)
      prompts.add(nocturneIntentPrompt(piece.userId, prompt));
  }
  return [...prompts].sort();
}

// === internal ===

const SAME_INTENT_JACCARD = 0.5;

function mostlyShared(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  const shared = [...left].filter((key) => right.has(key)).length;
  const union = left.size + right.size - shared;
  return union > 0 && shared / union >= SAME_INTENT_JACCARD;
}
const REJECTED_EDITS_LIMIT = 20;

/**
 * The pieces by their person and key alone: the prompt hashes a label keeps
 * are for retraction (`nocturneEvidence.retract`), not for the Curator.
 */
function refsOf(pieces: NocturnePieceRef[]): NocturnePieceRef[] {
  return pieces.map(({ userId, pieceKey }) => ({ userId, pieceKey }));
}
