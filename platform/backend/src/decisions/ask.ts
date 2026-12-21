/**
 * Typed System One questions for callers that own their key outright, such as
 * Nocturne: ask yes/no (`noul`) and graded (`score`) questions about a state
 * and get back probabilities, never text. Every call goes through the
 * caller's own circuit breaker.
 */
import type { DecisionCaller } from "./circuit-breaker";
import type { DecisionProvider } from "./providers";
import type { DecisionQuestions, DecisionState } from "./questions";
import {
  type AnswersParse,
  callDecisionModel,
  type DecisionCallResult,
} from "./transport";

export interface DecisionAsk<T> {
  caller: DecisionCaller;
  provider: DecisionProvider;
  model: string;
  apiKey: string;
  /** The key's own endpoint; the provider's configured one when null. */
  baseUrl: string | null;
  state: DecisionState;
  questions: DecisionQuestions;
  /** Reads and checks the answers, by question name; Nocturne's are the nocturne core's. */
  parseAnswers: (answers: Record<string, unknown>) => AnswersParse<T>;
  timeoutMs: number;
  signal?: AbortSignal;
}

export function askDecisionQuestions<T>(
  ask: DecisionAsk<T>,
): Promise<DecisionCallResult<T>> {
  return callDecisionModel({
    provider: ask.provider,
    model: ask.model,
    credential: { kind: "api_key", apiKey: ask.apiKey },
    baseUrl: ask.baseUrl,
    questions: ask.questions,
    state: () => ask.state,
    parseAnswers: ask.parseAnswers,
    timeoutMs: ask.timeoutMs,
    signal: ask.signal,
    breaker: { caller: ask.caller, scope: `provider:${ask.provider}` },
  });
}

/**
 * A score answer's levels, keyed `"0"`..`"levels - 1"`, normalized to sum to
 * 1; null unless exactly those keys are present and their sum, added in level
 * order, lies within `[1 - 0.01, 1 + 0.01]` (answers' probabilities are
 * rounded; anything further from 1 is a broken answer). An extra level would
 * shift every level's meaning, so it is refused, not dropped.
 */
export function scoreDistribution(
  probabilities: Readonly<Record<string, number>>,
  levels: number,
): number[] | null {
  if (Object.keys(probabilities).length !== levels) return null;
  const values = Array.from(
    { length: levels },
    (_, level) => probabilities[String(level)],
  );
  if (values.some((p) => p === undefined)) return null;
  const sum = values.reduce((total, p) => total + p, 0);
  if (
    !(
      sum >= 1 - PROBABILITY_SUM_TOLERANCE &&
      sum <= 1 + PROBABILITY_SUM_TOLERANCE
    )
  ) {
    return null;
  }
  return values.map((p) => p / sum);
}

// === Internal ===

const PROBABILITY_SUM_TOLERANCE = 0.01;
