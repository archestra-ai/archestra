/**
 * The typed questions a decision model answers, in the System One format.
 * Every provider is asked these and answers them; `providers.ts` translates
 * them at the wire.
 */
import { z } from "zod";

/** A graded judgment: the model answers a distribution over the ordered `criteria`. */
export const ScoreQuestionSchema = z.object({
  type: z.literal("score"),
  instructions: z.string(),
  criteria: z.array(z.string()).min(2),
});

/** A yes/no judgment: the model answers the probability of yes. */
export const NoulQuestionSchema = z.object({
  type: z.literal("noul"),
  instructions: z.string(),
});

export const DecisionQuestionSchema = z.discriminatedUnion("type", [
  ScoreQuestionSchema,
  NoulQuestionSchema,
]);

// Read-only views of the schemas' types, so callers may declare questions `as const`.
export interface ScoreQuestion {
  readonly type: "score";
  readonly instructions: string;
  readonly criteria: readonly string[];
}
export interface NoulQuestion {
  readonly type: "noul";
  readonly instructions: string;
}
export type DecisionQuestion = ScoreQuestion | NoulQuestion;

export type DecisionQuestions = Readonly<Record<string, DecisionQuestion>>;

/** What the questions are asked about: named text fields. */
export type DecisionState = Readonly<Record<string, string>>;
