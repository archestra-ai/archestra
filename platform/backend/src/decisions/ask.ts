/**
 * Typed System One questions for callers that own their key outright, such as
 * Dreamer: ask yes/no (`noul`) and graded (`score`) questions about a state
 * and get back probabilities, never text. Every call goes through the
 * caller's own circuit breaker.
 */
import type * as Wire from "@archestra/dreamer-rs/wire";
import { dreamerCore } from "@/services/dreamer-pipeline/core";
import type { DecisionCaller } from "./circuit-breaker";
import type { DecisionProvider } from "./providers";
import type { DecisionState } from "./questions";
import { callDecisionModel, type DecisionCallResult } from "./transport";

export interface DecisionAsk {
  caller: DecisionCaller;
  provider: DecisionProvider;
  model: string;
  apiKey: string;
  /** The key's own endpoint; the provider's configured one when null. */
  baseUrl: string | null;
  state: DecisionState;
  questions: Wire.Questions;
  timeoutMs: number;
  signal?: AbortSignal;
}

/** Answers read and checked by the dreamer core (`parse_answers`), by question name. */
export function askDecisionQuestions(
  ask: DecisionAsk,
): Promise<DecisionCallResult<Wire.Answers>> {
  return callDecisionModel({
    provider: ask.provider,
    model: ask.model,
    credential: { kind: "api_key", apiKey: ask.apiKey },
    baseUrl: ask.baseUrl,
    questions: ask.questions,
    state: () => ask.state,
    parseAnswers: (answers) => {
      const outcome = dreamerCore.parseDecisionAnswers({
        questions: ask.questions,
        answers,
      });
      return "answers" in outcome
        ? { ok: true, value: outcome.answers }
        : { ok: false, message: outcome.malformed };
    },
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
