import type {
  NocturneCuratorScopeOutcome,
  NocturneNoChangeSchema,
  NocturneProblem,
  NocturneRunStage,
  NocturneTask,
} from "@archestra/shared/nocturne";
import type { z } from "zod";

/** An insight's no-change, as stored: with the run that decided it. */
export type NocturneInsightNoChange = z.infer<typeof NocturneNoChangeSchema> & {
  runId: string;
};

// === Evidence ===

/**
 * A piece of evidence: a record's `sessionId` of one person. Two people may
 * name a session alike, so a piece is never named by its key alone; its
 * organization is that of the row that holds the reference.
 */
export type NocturnePieceRef = {
  userId: string;
  pieceKey: string;
};

/**
 * A piece as a snapshot (a proposal's citation, a label's piece) keeps it:
 * with the hashes of the prompts its record held, so a retraction of those
 * prompts finds it after the record is gone or cut anew. Null or absent when
 * unknown: any retraction of its session takes it.
 */
export type NocturnePieceSnapshot = NocturnePieceRef & {
  promptHashes?: NocturnePromptHash[] | null;
  /**
   * The prompts the item's own entries of the piece come from: what tells
   * two items of one long session apart (`sameIntent`). Null or absent when
   * unknown.
   */
  intentPrompts?: NocturnePromptHash[] | null;
};

/**
 * One piece a proposal rests on, as it stood when the proposal was written.
 * A proposal's citations are `[]` once every piece is retracted.
 */
export type NocturneCitation = NocturnePieceSnapshot & {
  /** The record's repo in canonical form; null when it has none or is unknown. */
  canonicalRepo: string | null;
  day: string;
};

/**
 * A task or problem as the Miner gives it: with the hashes of the prompts it
 * comes from when the Miner named them.
 */
export type NocturneMinedTask = NocturneTask & {
  promptHashes?: NocturnePromptHash[];
};
export type NocturneMinedProblem = NocturneProblem & {
  promptHashes?: NocturnePromptHash[];
};

/**
 * A task or problem as a record stores it: with the hash of its content, so
 * a link to it holds only while the entry still says the same.
 */
export type NocturneStoredTask = NocturneMinedTask & { contentHash: string };
export type NocturneStoredProblem = NocturneMinedProblem & {
  contentHash: string;
};

/**
 * The next free entry number of a record, per kind (`t`, `p`): an id once
 * given is never given to another entry of the record.
 */
export type NocturneEntryIdFloor = { t: number; p: number };

/**
 * A prompt of an uploaded session, wherever the session is cut
 * (`nocturnePromptHash` in models/nocturne-evidence.ts): a prompt typed twice
 * ("continue") hashes apart.
 */
export type NocturnePromptHash = string & {
  readonly __brand: "NocturnePromptHash";
};

/** Why a piece may never be evidence again: its owner deleted it, or the Miner skipped it as private. */
export type NocturneTombstoneReason = "deleted" | "skipped";

// === Curator failures ===

/** A scope's outcome as the run keeps it: a failure carries where and why. */
export type NocturneCuratorKeptOutcome = NocturneCuratorScopeOutcome;
export type {
  NocturneCuratorFailureReason,
  NocturneCuratorScopeFailure,
  NocturneCuratorScopeRef,
} from "@archestra/shared/nocturne";

/**
 * What the tokens of a run are counted under: its stages, and its System-1
 * decision calls (triage, review scores), which no chat turn counts.
 */
export type NocturneTokenStage = NocturneRunStage | "decision";

/** The tokens a run spent per stage. */
export type NocturneStageTokens = Partial<
  Record<NocturneTokenStage, { input: number; output: number }>
>;
