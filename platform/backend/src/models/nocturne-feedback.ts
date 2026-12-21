import type { Label } from "@archestra/nocturne-rs/wire";
import type { NocturneScope } from "@archestra/shared/nocturne";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import type {
  NocturnePieceSnapshot,
  NocturnePromptHash,
} from "@/types/nocturne";
import type { NocturnePieceId } from "./nocturne-evidence";
import { proposalRecordIds } from "./nocturne-visibility";

export const nocturneFeedback = {
  /**
   * What people said `bad` to, the newest first, for the Curator: the
   * organization's, never one person's. The core decides which scope reads
   * and holds back what.
   */
  async badLabels(organizationId: string): Promise<Label[]> {
    const labels = schema.nocturneLabelsTable;
    const proposals = schema.nocturneProposalsTable;
    const insights = schema.nocturneInsightsTable;
    const rows = await db
      .select({
        targetType: labels.targetType,
        targetId: labels.targetId,
        feedback: labels.feedback,
        pieces: labels.pieces,
        canonicalRepo: labels.canonicalRepo,
        changeKind: proposals.changeKind,
        target: proposals.target,
        scope: proposals.scope,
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
        and(eq(labels.organizationId, organizationId), eq(labels.label, "bad")),
      )
      .orderBy(desc(labels.updatedAt), desc(labels.id));

    return rows.map((row) => ({
      ...row,
      pieces: (row.pieces ?? []).map(({ userId, pieceKey, intentPrompts }) => ({
        userId,
        pieceKey,
        intentPrompts,
      })),
    }));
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

/**
 * A prompt as `sameIntent` compares it: of its person. A prompt hash names
 * the session id, which two people may both upload, so their equal prompts
 * hash alike; owner-qualified piece ids keep them apart, and so must this.
 */
export type NocturneIntentPrompt = string & {
  readonly __brand: "NocturneIntentPrompt";
};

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

function nocturneIntentPrompt(
  userId: string,
  hash: NocturnePromptHash,
): NocturneIntentPrompt {
  return `${userId}:${hash}` as NocturneIntentPrompt;
}

const SAME_INTENT_JACCARD = 0.5;

function mostlyShared(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  const shared = [...left].filter((key) => right.has(key)).length;
  const union = left.size + right.size - shared;
  return union > 0 && shared / union >= SAME_INTENT_JACCARD;
}
