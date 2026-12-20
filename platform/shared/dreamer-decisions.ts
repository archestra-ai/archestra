/**
 * Dreamer's System-1 decisions in one place: the questions, the thresholds
 * and the formulas of the pre-Miner triage and the post-Curator review score,
 * and the review order built on them. Pure: the backend asks the questions,
 * `dreamer-local` mirrors this module in Rust, and the frontend sorts with
 * the same order the backend lists in.
 */
import type { DreamerDecisionProvider } from "./dreamer";

// === Triage ===

/** Bumped whenever a triage question or the way its answers are read changes. */
export const DREAMER_TRIAGE_SPEC_VERSION = "dreamer-triage/1";

/**
 * Longer rendered pieces get no triage call: a small model reads such a
 * transcript poorly, and those pieces are rare and usually rich. They go to
 * the Miner, which also judges their privacy.
 */
export const DREAMER_TRIAGE_MAX_CHARS = 60_000;

/** At or above this probability of sensitive content, the piece is skipped as private. */
export const DREAMER_TRIAGE_PRIVACY_THRESHOLD = 0.5;

/** The low-signal cut for Jev's models. */
export const DREAMER_TRIAGE_SKIP_THRESHOLD_JEV = 0.25;
/** The low-signal cut for OpenAI-wire models (OpenAI, OpenRouter). */
export const DREAMER_TRIAGE_SKIP_THRESHOLD_OPENAI = 0.15;

/**
 * Both friction and chore probabilities below this skip the Miner. Low on
 * purpose: a skipped piece loses its lessons for good, a mined one only costs
 * a call. Per provider because their models are calibrated differently; the
 * values are starting points to retune on labeled pieces, and a change is a
 * new triage spec (the threshold is part of a triage's identity).
 */
export function dreamerTriageSkipThreshold(
  provider: DreamerDecisionProvider,
): number {
  switch (provider) {
    case "jev":
      return DREAMER_TRIAGE_SKIP_THRESHOLD_JEV;
    case "openrouter":
    case "openai":
      return DREAMER_TRIAGE_SKIP_THRESHOLD_OPENAI;
  }
}

/** The model a Jev decision key asks when the settings name none. */
export const DREAMER_DEFAULT_JEV_DECISION_MODEL = "jev-1.16.0";

/**
 * The state a triage is asked about. `transcript` is the user prompt the
 * Miner would get for the same part with no previous record: the same
 * rendering, and what `DREAMER_TRIAGE_MAX_CHARS` counts (Unicode code points).
 */
export type DreamerTriageState = { transcript: string };

export const DREAMER_TRIAGE_QUESTIONS = {
  friction: {
    type: "noul",
    instructions:
      "In `transcript`, did the user have to correct, redirect or push back on the coding agent, or did the agent struggle with a problem (repeated failed attempts, a wrong approach the user had to stop, a misunderstood task)? Do not count: a compiler, type-check, lint or test error the agent fixed on its own within a turn or two; ordinary back-and-forth that refines a request; the user moving on to the next task.",
  },
  chore: {
    type: "noul",
    instructions:
      "Does `transcript` show a multi-step workflow that people are likely to repeat in other sessions, such as a release, a migration, a deployment, setting up an environment, or a recurring review or triage procedure? Do not count: one-off lookups, status checks, reading or explaining code, simple questions and answers, or a single small edit.",
  },
  sensitive: {
    type: "noul",
    instructions:
      "Does `transcript` contain sensitive personal content: someone's medical or health information; personal identity data such as government ids, home addresses, private phone numbers or bank details; details of someone's private life; personal finances; or hostile HR matters about a named colleague (complaints, discipline, performance disputes)? Do not count: ordinary engineering work, internal company code, tickets, chat or pull-request discussion, work email addresses, test fixtures or obviously fake sample data.",
  },
} as const;

export type DreamerTriageProbabilities = {
  friction: number;
  chore: number;
  sensitive: number;
};

/**
 * What a triage's answers decide, privacy first: a private piece is never
 * mined or kept, whatever else it holds.
 */
export type DreamerTriageVerdict = "private" | "low_signal" | "mine";

export function dreamerTriageVerdict(
  p: DreamerTriageProbabilities,
  skipThreshold: number,
): DreamerTriageVerdict {
  if (p.sensitive >= DREAMER_TRIAGE_PRIVACY_THRESHOLD) return "private";
  return p.friction < skipThreshold && p.chore < skipThreshold
    ? "low_signal"
    : "mine";
}

/** Whether `text` has more than `limit` code points, without counting past it. */
export function exceedsChars(text: string, limit: number): boolean {
  // Each code point takes one or two UTF-16 units: no need to count either way.
  if (text.length <= limit) return false;
  if (text.length > 2 * limit) return true;
  let count = 0;
  for (const _ of text) {
    if (++count > limit) return true;
  }
  return false;
}

// === Review score ===

/** Bumped whenever a score question or the formula changes. */
export const DREAMER_SCORE_SPEC_VERSION = "dreamer-score/1";

/** Proposals scored at once: each is one short call. */
export const DREAMER_SCORE_CONCURRENCY = 4;

/**
 * Each field of a score's state is cut to this many code points: a new
 * skill's files can run long, and the judgment needs their gist, not all.
 */
export const DREAMER_SCORE_MAX_FIELD_CHARS = 20_000;

/** The first `limit` code points of `text`. */
export function headChars(text: string, limit: number): string {
  if (!exceedsChars(text, limit)) return text;
  let end = 0;
  let count = 0;
  for (const char of text) {
    if (count++ === limit) break;
    end += char.length;
  }
  return text.slice(0, end);
}

/**
 * The state a proposal is scored on: what it changes, where, the evidence it
 * cites (insights, not transcripts) and the Curator's rationale.
 */
export type DreamerScoreState = {
  change_kind: string;
  target: string;
  change: string;
  evidence: string;
  rationale: string;
};

export const DREAMER_SCORE_QUESTIONS = {
  actionable_quality: {
    type: "score",
    instructions:
      "How actionable and valuable is `change`, a proposed change of kind `change_kind` to a coding agent's instructions at `target`, given the evidence it rests on (`evidence`) and its `rationale`?",
    criteria: [
      "Useless or harmful: vague, wrong for the evidence, or it would mislead an agent.",
      "Weak: a generic reminder, or a fix for a one-time slip an agent would rarely need again.",
      "Usable: a specific instruction, but narrow, partly redundant, or only loosely tied to the evidence.",
      "Good: a specific, concrete instruction that addresses a recurring problem the evidence shows.",
      "Excellent: a precise, verifiable instruction or workflow that clearly prevents a recurring failure or saves repeated work the evidence shows.",
    ],
  },
  generic_platitude: {
    type: "noul",
    instructions:
      "Is `change` generic advice that fits almost any project (such as write tests, be careful, follow best practices, communicate clearly), or a rule with no concrete project-specific reason, command, path or example? Do not count: short rules that name a specific command, file, tool, convention or failure of this project.",
  },
  umbrella_or_bundled: {
    type: "noul",
    instructions:
      "Does `change` bundle unrelated problems, topics or owners into one proposal, so that accepting one part means accepting unrelated changes with it? Do not count: several steps of one workflow, or several edits that all serve one goal.",
  },
  short_lived_or_trivial: {
    type: "noul",
    instructions:
      "Is `change` about something short-lived or trivial: a hobby or throwaway side project, a one-time event, a temporary state that will soon be stale, or a stub with almost no content? Do not count: durable conventions of an active codebase or team, even when the change itself is small.",
  },
  rewrites_unrelated_user_text: {
    type: "noul",
    instructions:
      "Does `change` remove, shorten, reword or reorder existing text people wrote that is unrelated to the problem in `evidence`, for example compressing other rules to make room? Do not count: edits to the very lines the evidence is about, or text that is only added.",
  },
} as const;

export type DreamerScoreFlags = {
  generic_platitude: number;
  umbrella_or_bundled: number;
  short_lived_or_trivial: number;
  rewrites_unrelated_user_text: number;
};

/** `sum(i * p_i) / (levels - 1)`: the expected level, in [0, 1]. */
export function dreamerActionableQuality(
  distribution: readonly number[],
): number {
  const top = distribution.length - 1;
  if (top <= 0) return 0;
  const expected = distribution.reduce((sum, p, level) => sum + level * p, 0);
  return Math.min(1, Math.max(0, expected / top));
}

/**
 * `weight * actionable_quality * (1 - max(flags))`: any one serious flaw
 * sinks the proposal, however good the rest; the Curator's weight keeps its
 * scale, so scored and unscored proposals compare.
 */
export function dreamerReviewScore(params: {
  weight: number;
  actionableQuality: number;
  flags: DreamerScoreFlags;
}): number {
  const worst = Math.max(
    params.flags.generic_platitude,
    params.flags.umbrella_or_bundled,
    params.flags.short_lived_or_trivial,
    params.flags.rewrites_unrelated_user_text,
  );
  return Math.max(0, params.weight * params.actionableQuality * (1 - worst));
}

// === Review order ===

/** What the review order reads of a proposal. */
export type DreamerReviewOrdered = {
  id: string;
  supportPieces: number;
  body: { weight: number; decision_score?: { review_score: number } };
};

/**
 * The review score when one was given (0 included), else the Curator's
 * weight; a proposal with neither (a malformed stored body) ranks last.
 */
export function dreamerEffectiveScore(proposal: DreamerReviewOrdered): number {
  const score =
    proposal.body.decision_score?.review_score ?? proposal.body.weight;
  return Number.isFinite(score) ? score : Number.NEGATIVE_INFINITY;
}

/**
 * The order proposals are listed and stepped through: the highest effective
 * score first, then the one more pieces support, then by id so every read
 * agrees. With no scores it is the weight order.
 */
export function dreamerReviewOrder(
  a: DreamerReviewOrdered,
  b: DreamerReviewOrdered,
): number {
  // Compared, not subtracted: two proposals with no score are a tie, not NaN.
  const scoreA = dreamerEffectiveScore(a);
  const scoreB = dreamerEffectiveScore(b);
  return (
    (scoreA === scoreB ? 0 : scoreB > scoreA ? 1 : -1) ||
    b.supportPieces - a.supportPieces ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}
