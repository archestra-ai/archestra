import type {
  DreamerCuratorScopeOutcome,
  DreamerNoChangeSchema,
  DreamerProblem,
  DreamerRunStage,
  DreamerTask,
} from "@archestra/shared/dreamer";
import type { z } from "zod";

/** An insight's no-change, as stored: with the run that decided it. */
export type DreamerInsightNoChange = z.infer<typeof DreamerNoChangeSchema> & {
  runId: string;
};

// === Evidence ===

/**
 * A piece of evidence: a record's `sessionId` of one person. Two people may
 * name a session alike, so a piece is never named by its key alone; its
 * organization is that of the row that holds the reference.
 */
export type DreamerPieceRef = {
  userId: string;
  pieceKey: string;
};

/**
 * A piece as a snapshot (a proposal's citation, a label's piece) keeps it:
 * with the hashes of the prompts its record held, so a retraction of those
 * prompts finds it after the record is gone or cut anew. Null or absent when
 * unknown: any retraction of its session takes it.
 */
export type DreamerPieceSnapshot = DreamerPieceRef & {
  promptHashes?: DreamerPromptHash[] | null;
  /**
   * The prompts the item's own entries of the piece come from: what tells
   * two items of one long session apart (`sameIntent`). Null or absent when
   * unknown.
   */
  intentPrompts?: DreamerPromptHash[] | null;
};

/**
 * One piece a proposal rests on, as it stood when the proposal was written.
 * A proposal's citations are `[]` once every piece is retracted.
 */
export type DreamerCitation = DreamerPieceSnapshot & {
  /** The record's repo in canonical form; null when it has none or is unknown. */
  canonicalRepo: string | null;
  day: string;
};

/**
 * A task or problem as the Miner gives it: with the hashes of the prompts it
 * comes from when the Miner named them.
 */
export type DreamerMinedTask = DreamerTask & {
  promptHashes?: DreamerPromptHash[];
};
export type DreamerMinedProblem = DreamerProblem & {
  promptHashes?: DreamerPromptHash[];
};

/**
 * A task or problem as a record stores it: with the hash of its content, so
 * a link to it holds only while the entry still says the same.
 */
export type DreamerStoredTask = DreamerMinedTask & { contentHash: string };
export type DreamerStoredProblem = DreamerMinedProblem & {
  contentHash: string;
};

/**
 * The next free entry number of a record, per kind (`t`, `p`): an id once
 * given is never given to another entry of the record.
 */
export type DreamerEntryIdFloor = { t: number; p: number };

/**
 * A prompt of an uploaded session, wherever the session is cut
 * (`dreamerPromptHash` in models/dreamer-evidence.ts): a prompt typed twice
 * ("continue") hashes apart.
 */
export type DreamerPromptHash = string & {
  readonly __brand: "DreamerPromptHash";
};

/** Why a piece may never be evidence again: its owner deleted it, or the Miner skipped it as private. */
export type DreamerTombstoneReason = "deleted" | "skipped";

// === Curator failures ===

/** A scope's outcome as the run keeps it: a failure carries where and why. */
export type DreamerCuratorKeptOutcome = DreamerCuratorScopeOutcome;
export type {
  DreamerCuratorFailureReason,
  DreamerCuratorScopeFailure,
  DreamerCuratorScopeRef,
} from "@archestra/shared/dreamer";

/**
 * What the tokens of a run are counted under: its stages, and its System-1
 * decision calls (triage, review scores), which no chat turn counts.
 */
export type DreamerTokenStage = DreamerRunStage | "decision";

/** The tokens a run spent per stage. */
export type DreamerStageTokens = Partial<
  Record<DreamerTokenStage, { input: number; output: number }>
>;
