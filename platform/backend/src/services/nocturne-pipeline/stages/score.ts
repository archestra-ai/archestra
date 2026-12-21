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
import { pool } from "../run/pool";
import type { CuratorStage } from "../run/state";

/**
 * Score each proposal the Curator routed, before it is published, with the
 * organization's decision model; none without one. A proposal whose call
 * fails stays unscored and is listed by its weight: no proposal is dropped.
 * Each score is checkpointed as it comes, by the proposal's scope and call,
 * so a resumed run asks only for the rest.
 */
export async function score(params: {
  run: RunContext;
  state: CuratorStage;
  signal: AbortSignal;
}): Promise<void> {
  const { run, state, signal } = params;
  const routed = routedProposals(state);
  if (routed.length === 0) return;
  const decisions = await nocturneDecisions(run.organizationId);
  // Only scores of the model asked now are published: a stale one is
  // dropped, even when no new call replaces it, and its proposal is listed
  // by its weight.
  const scores = currentScores(state.scores, decisions);
  if (state.scores) state.scores = scores;
  if (decisions.kind !== "enabled") return;
  const { client } = decisions;
  const pending = routed.filter(({ key }) => scores[key] === undefined);
  if (pending.length === 0) return;
  // One save at a time, each of every score so far.
  let saved = Promise.resolve();
  await pool({
    items: pending,
    limit: nocturneDecisionSpec().score_concurrency,
    signal,
    fn: async ({ key, routed }, itemSignal) => {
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
      saved = saved.then(() => run.checkpoint(state));
      await saved;
    },
  });
}

// === internal ===

/**
 * The proposals the Curator's scopes routed, keyed by the scope and the call
 * that submitted it: the key the core publishes its score by.
 */
function routedProposals(
  state: CuratorStage,
): Array<{ key: string; routed: Wire.Routed }> {
  return (state.curator?.scopes ?? []).flatMap((scope) =>
    scope.receipts.flatMap((receipt) =>
      receipt.tool === "submit_proposal" && receipt.routed
        ? [{ key: `${scope.key}:${receipt.callId}`, routed: receipt.routed }]
        : [],
    ),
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
