/**
 * Typed System One questions for callers that own their key outright, such as
 * Dreamer: ask yes/no (`noul`) and graded (`score`) questions about a state
 * and get back probabilities, never text. Every call goes through the
 * caller's own circuit breaker.
 */
import { z } from "zod";
import type { DecisionCaller } from "./circuit-breaker";
import type { DecisionProvider } from "./providers";
import type {
  DecisionQuestion,
  DecisionQuestions,
  DecisionState,
  NoulQuestion,
  ScoreQuestion,
} from "./questions";
import {
  type AnswersParse,
  callDecisionModel,
  type DecisionCallResult,
} from "./transport";

export interface NoulAnswer {
  type: "noul";
  /** Probability of yes, in [0, 1]. */
  probability: number;
}

export interface ScoreAnswer {
  type: "score";
  /** Probability of each level, index-aligned with the question's `criteria`; sums to 1. */
  distribution: readonly number[];
}

export type DecisionAnswer<Q extends DecisionQuestion> = Q extends ScoreQuestion
  ? ScoreAnswer
  : Q extends NoulQuestion
    ? NoulAnswer
    : never;

export type DecisionAnswers<Qs extends DecisionQuestions> = {
  readonly [Name in keyof Qs]: DecisionAnswer<Qs[Name]>;
};

export interface DecisionAsk<Qs extends DecisionQuestions> {
  caller: DecisionCaller;
  provider: DecisionProvider;
  model: string;
  apiKey: string;
  /** The key's own endpoint; the provider's configured one when null. */
  baseUrl: string | null;
  state: DecisionState;
  questions: Qs;
  timeoutMs: number;
  signal?: AbortSignal;
}

/** @public consumed by Dreamer's decision stages */
export function askDecisionQuestions<const Qs extends DecisionQuestions>(
  ask: DecisionAsk<Qs>,
): Promise<DecisionCallResult<DecisionAnswers<Qs>>> {
  return callDecisionModel({
    provider: ask.provider,
    model: ask.model,
    credential: { kind: "api_key", apiKey: ask.apiKey },
    baseUrl: ask.baseUrl,
    questions: ask.questions,
    state: () => ask.state,
    parseAnswers: (answers) => parseAnswers(ask.questions, answers),
    timeoutMs: ask.timeoutMs,
    signal: ask.signal,
    breaker: { caller: ask.caller, scope: `provider:${ask.provider}` },
  });
}

// === Internal ===

/** Answers' probabilities are rounded; anything further from 1 is a broken answer. */
const PROBABILITY_SUM_TOLERANCE = 0.01;

const NoulWireSchema = z.object({
  type: z.literal("noul"),
  noul: z.number().min(0).max(1),
});

const ScoreWireSchema = z.object({
  type: z.literal("score"),
  probabilities: z.record(z.string(), z.number().nonnegative()),
});

function parseAnswers<Qs extends DecisionQuestions>(
  questions: Qs,
  answers: Record<string, unknown>,
): AnswersParse<DecisionAnswers<Qs>> {
  const parsed: Record<string, NoulAnswer | ScoreAnswer> = {};
  for (const [name, question] of Object.entries(questions)) {
    const answer = parseAnswer(question, answers[name]);
    if (!answer.ok) {
      return {
        ok: false,
        message: `Decision model answer to "${name}" ${answer.problem}`,
        cause: answer.cause,
      };
    }
    parsed[name] = answer.value;
  }
  // Every question name was answered with its question's kind above.
  return { ok: true, value: parsed as DecisionAnswers<Qs> };
}

type AnswerParse =
  | { ok: true; value: NoulAnswer | ScoreAnswer }
  | { ok: false; problem: string; cause?: unknown };

function parseAnswer(question: DecisionQuestion, raw: unknown): AnswerParse {
  switch (question.type) {
    case "noul": {
      const answer = NoulWireSchema.safeParse(raw);
      return answer.success
        ? { ok: true, value: { type: "noul", probability: answer.data.noul } }
        : {
            ok: false,
            problem: "is not a yes/no probability",
            cause: answer.error,
          };
    }
    case "score": {
      const answer = ScoreWireSchema.safeParse(raw);
      if (!answer.success) {
        return { ok: false, problem: "is not a score", cause: answer.error };
      }
      const levels = question.criteria.map(
        (_, level) => answer.data.probabilities[String(level)] ?? Number.NaN,
      );
      const sum = levels.reduce((total, p) => total + p, 0);
      // NaN (a missing level) fails this comparison too.
      if (!(Math.abs(sum - 1) <= PROBABILITY_SUM_TOLERANCE)) {
        return {
          ok: false,
          problem: `is not a distribution over ${levels.length} levels`,
        };
      }
      return {
        ok: true,
        value: { type: "score", distribution: levels.map((p) => p / sum) },
      };
    }
  }
}
