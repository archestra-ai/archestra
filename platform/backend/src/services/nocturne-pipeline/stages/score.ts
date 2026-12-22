import type * as Wire from "@archestra/nocturne-rs/wire";
import type { NocturneDecisionScore } from "@archestra/shared/nocturne";
import logger from "@/logging";
import {
  type NocturneDecisionClient,
  type NocturneDecisions,
  decisionCostOf,
  nocturneDecisions,
} from "../../nocturne-decisions";
import { errorName } from "../../nocturne-run-support";
import { nocturneDecisionSpec, nocturneCore } from "../core";
import type { RunContext } from "../run/context";
import { pool, sharedLimit } from "../run/pool";
import type { CuratorStage } from "../run/state";
import type { ScopeProgress } from "./curate/progress";

/**
 * Scores the proposals the Curator's scopes routed, each scope's before it
 * is published, with the organization's decision model; none without one. A
 * proposal whose call fails stays unscored and is listed by its weight: no
 * proposal is dropped. Each score is saved as it comes, by the proposal's
 * scope and call, so a resumed run asks only for the rest. The scopes of an
 * attempt share one scorer: its client, and how many calls it has out.
 */
export function proposalScorer(params: {
  run: RunContext;
  state: CuratorStage;
  /** Keeps the state, after every write asked for before. */
  save: () => Promise<void>;
}): (scope: ScopeProgress, signal: AbortSignal) => Promise<void> {
  const { run, state, save } = params;
  const limit = nocturneDecisionSpec().score_concurrency;
  const turn = sharedLimit(limit);
  // Read once, when a scope first has a proposal to score.
  let opened: Promise<Scoring> | undefined;
  const open = async (): Promise<Scoring> => {
    const decisions = await nocturneDecisions(run.organizationId);
    // Only scores of the model asked now are published: a stale one is
    // dropped, even when no new call replaces it, and its proposal is listed
    // by its weight.
    const scores = currentScores(state.scores, decisions);
    if (state.scores) state.scores = scores;
    return {
      scores,
      client: decisions.kind === "enabled" ? decisions.client : null,
    };
  };
  return async (scope, signal) => {
    const proposals = routedProposals(scope);
    if (proposals.length === 0) return;
    opened ??= open();
    const { scores, client } = await opened;
    if (!client) return;
    await pool({
      items: proposals.filter(({ key }) => scores[key] === undefined),
      limit,
      signal,
      fn: ({ key, routed }, itemSignal) =>
        turn(async () => {
          itemSignal.throwIfAborted();
          const answer = await scoreOne({
            client,
            routed,
            insights: state.insights.filter(({ id }) =>
              routed.insight_ids.includes(id),
            ),
            run,
            signal: itemSignal,
          });
          if (!answer) return;
          scores[key] = answer;
          state.scores = scores;
          await save();
        }),
    });
  };
}

// === internal ===

type Scoring = {
  scores: Record<string, NocturneDecisionScore>;
  /** Null when decisions are off or their key cannot be read. */
  client: NocturneDecisionClient | null;
};

/**
 * The proposals the scope routed, keyed by the scope, and the turn and call that
 * submitted it: the key the core publishes its score by.
 */
function routedProposals({ key, receipts }: ScopeProgress) {
  return receipts.flatMap((receipt) =>
    receipt.tool === "submit_proposal" && receipt.routed
      ? [
          {
            key: `${key}:${receipt.turn}:${receipt.callId}`,
            routed: receipt.routed,
          },
        ]
      : [],
  );
}

async function scoreOne(params: {
  client: NocturneDecisionClient;
  routed: Wire.Routed;
  insights: Wire.CitedInsight[];
  run: RunContext;
  signal: AbortSignal;
}): Promise<NocturneDecisionScore | null> {
  const { client, routed, insights } = params;
  let ask: Wire.ScoreAsk;
  try {
    ask = nocturneCore.scoreAsk({ routed, insights });
  } catch (error) {
    // A proposal the core cannot read is listed by its weight, as one whose call failed.
    logger.warn(
      { runId: params.run.runId, errorName: errorName(error) },
      "Nocturne run: a proposal was left unscored",
    );
    return null;
  }
  const result = await client.ask({
    questions: ask.questions,
    state: ask.state,
    lease: params.run.lease,
    signal: params.signal,
  });
  if (!result.ok) {
    params.signal.throwIfAborted();
    logger.warn(
      {
        runId: params.run.runId,
        reason: result.failure.reason,
        ...(result.failure.reason === "http" && {
          status: result.failure.status,
          detail: result.failure.detail,
        }),
      },
      "Nocturne run: a proposal was left unscored",
    );
    return null;
  }
  return nocturneCore.scoreSettle({
    provider: client.provider,
    model: client.model,
    weight: routed.weight,
    answers: result.value,
    cost: decisionCostOf(result),
  });
}

/**
 * The kept scores from the current spec and the model decisions run on (also
 * when its key cannot be read now); none when decisions are off.
 */
function currentScores(
  kept: Record<string, NocturneDecisionScore> | undefined,
  decisions: NocturneDecisions,
): Record<string, NocturneDecisionScore> {
  let target: { provider: string; model: string };
  switch (decisions.kind) {
    case "disabled":
      return {};
    case "enabled":
      target = decisions.client;
      break;
    case "unavailable":
      target = decisions;
      break;
  }
  return Object.fromEntries(
    Object.entries(kept ?? {}).filter(
      ([, score]) =>
        score.spec_version === nocturneDecisionSpec().score_spec_version &&
        score.provider === target.provider &&
        score.model === target.model,
    ),
  );
}
