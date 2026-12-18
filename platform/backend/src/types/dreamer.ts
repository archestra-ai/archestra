import type {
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

/** The tokens a run spent per stage. */
export type DreamerStageTokens = Partial<
  Record<DreamerRunStage, { input: number; output: number }>
>;

// === Curator trajectories ===

/** What a curator model turn was for. */
export const DreamerCuratorTurnPurposeSchema = z.enum(["agent", "compaction"]);
export type DreamerCuratorTurnPurpose = z.infer<
  typeof DreamerCuratorTurnPurposeSchema
>;

/**
 * The messages a turn added after the agent's last answer: the brief of the
 * first turn, then each turn's tool results.
 */
export const DreamerCuratorTurnInputSchema = z.array(
  z.discriminatedUnion("role", [
    z.object({ role: z.literal("user"), content: z.string() }),
    z.object({
      role: z.literal("tool"),
      toolCallId: z.string(),
      name: z.string(),
      content: z.string(),
      isError: z.boolean(),
    }),
  ]),
);
export type DreamerCuratorTurnInput = z.infer<
  typeof DreamerCuratorTurnInputSchema
>;

/** Why a summary turn was not taken; the scope goes on uncompacted. */
export const DreamerCuratorCompactionFailureSchema = z.enum([
  "model_failed",
  "truncated",
  "unstorable",
]);
export type DreamerCuratorCompactionFailure = z.infer<
  typeof DreamerCuratorCompactionFailureSchema
>;

/** A turn's answer as a trajectory keeps it: the reasoning stays with the provider's turn, not here. */
export const DreamerCuratorTurnOutputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("answered"),
    content: z.string(),
    toolCalls: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        arguments: z.record(z.string(), z.unknown()),
      }),
    ),
    usage: z.object({ inputTokens: z.number(), outputTokens: z.number() }),
  }),
  z.object({
    kind: z.literal("failed"),
    reason: DreamerCuratorCompactionFailureSchema,
    /** What the provider billed for the call, when it answered. */
    usage: z
      .object({ inputTokens: z.number(), outputTokens: z.number() })
      .nullable()
      .optional(),
  }),
]);
export type DreamerCuratorTurnOutput = z.infer<
  typeof DreamerCuratorTurnOutputSchema
>;

/** What the host answered one of a turn's host-tool calls with. */
export const DreamerCuratorHostResultSchema = z.object({
  callId: z.string(),
  tool: z.enum(["resolve_target", "submit_proposal"]),
  result: z.record(z.string(), z.unknown()),
});
export type DreamerCuratorHostResult = z.infer<
  typeof DreamerCuratorHostResultSchema
>;

/** An insight the curator left without a proposal, and why. */
export const DreamerCuratorSkippedSchema = z.strictObject({
  insight_id: z.string(),
  category: DreamerSkipReasonSchema,
  detail: z.string(),
});

/** How a curator scope's agent ended. */
export const DreamerCuratorScopeOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("done"),
    skipped: z.array(DreamerCuratorSkippedSchema),
  }),
  z.object({ kind: z.literal("failed"), reason: z.string() }),
]);
export type DreamerCuratorScopeOutcome = z.infer<
  typeof DreamerCuratorScopeOutcomeSchema
>;

/** A curator scope's trajectory as a run lists it. */
export const DreamerTrajectorySummarySchema = z.object({
  id: z.string().uuid(),
  scopeKey: z.string(),
  turnCount: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  outcome: DreamerCuratorScopeOutcomeSchema.nullable(),
  createdAt: z.coerce.date(),
});
export type DreamerTrajectorySummary = z.infer<
  typeof DreamerTrajectorySummarySchema
>;

/** One turn of a trajectory. */
export const DreamerTrajectoryTurnSchema = z.object({
  id: z.string().uuid(),
  ordinal: z.number().int(),
  purpose: DreamerCuratorTurnPurposeSchema,
  input: DreamerCuratorTurnInputSchema.nullable(),
  output: DreamerCuratorTurnOutputSchema,
  hostResults: z.array(DreamerCuratorHostResultSchema),
  createdAt: z.coerce.date(),
});
export type DreamerTrajectoryTurn = z.infer<typeof DreamerTrajectoryTurnSchema>;

/** A curator scope's trajectory with its turns, in the order they were kept. */
export const DreamerTrajectorySchema = DreamerTrajectorySummarySchema.extend({
  runId: z.string().uuid(),
  turns: z.array(DreamerTrajectoryTurnSchema),
});
export type DreamerTrajectory = z.infer<typeof DreamerTrajectorySchema>;
