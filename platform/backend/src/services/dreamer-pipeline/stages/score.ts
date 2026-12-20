import type * as Wire from "@archestra/dreamer-rs/wire";
import type { DreamerDecisionScore } from "@archestra/shared/dreamer";
import {
  DREAMER_SCORE_CONCURRENCY,
  DREAMER_SCORE_MAX_FIELD_CHARS,
  DREAMER_SCORE_QUESTIONS,
  DREAMER_SCORE_SPEC_VERSION,
  type DreamerScoreState,
  dreamerActionableQuality,
  dreamerReviewScore,
  headChars,
} from "@archestra/shared/dreamer-decisions";
import logger from "@/logging";
import {
  type DreamerDecisionClient,
  type DreamerDecisions,
  decisionCostOf,
  dreamerDecisions,
} from "../../dreamer-decisions";
import type { RunContext } from "../run/context";
import { pool } from "../run/pool";
import type { CuratorStage, RunInsight } from "../run/state";
import { routedProposals, targetOf } from "./publish";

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
  const decisions = await dreamerDecisions(run.organizationId);
  // Only scores of the model asked now are published: a stale one is
  // dropped, even when no new call replaces it, and its proposal is listed
  // by its weight.
  const scores = currentScores(state.scores, decisions);
  if (state.scores) state.scores = scores;
  if (decisions.kind !== "enabled") return;
  const { client } = decisions;
  const pending = routed.filter(({ key }) => scores[key] === undefined);
  if (pending.length === 0) return;
  const insights = new Map(state.insights.map((i) => [i.id, i]));
  // One save at a time, each of every score so far.
  let saved = Promise.resolve();
  await pool({
    items: pending,
    limit: DREAMER_SCORE_CONCURRENCY,
    signal,
    fn: async ({ key, routed }, itemSignal) => {
      const answer = await scoreOne({
        client,
        routed,
        insights,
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

/** The state a proposal is scored on. */
function scoreStateOf(
  routed: Wire.Routed,
  insights: ReadonlyMap<string, RunInsight>,
): DreamerScoreState {
  const cut = (text: string) => headChars(text, DREAMER_SCORE_MAX_FIELD_CHARS);
  return {
    change_kind: routed.change,
    target: targetOf(routed.destination),
    change: cut(changeText(routed)),
    evidence: cut(evidenceText(routed, insights)),
    rationale: cut(routed.rationale),
  };
}

async function scoreOne(params: {
  client: DreamerDecisionClient;
  routed: Wire.Routed;
  insights: ReadonlyMap<string, RunInsight>;
  run: RunContext;
  signal: AbortSignal;
}): Promise<DreamerDecisionScore | null> {
  const { client, routed } = params;
  const result = await client.ask({
    questions: DREAMER_SCORE_QUESTIONS,
    state: scoreStateOf(routed, params.insights),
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
      "Dreamer run: a proposal was left unscored",
    );
    return null;
  }
  const answers = result.value;
  const distribution = answers.actionable_quality.distribution;
  const actionableQuality = dreamerActionableQuality(distribution);
  const flags = {
    generic_platitude: answers.generic_platitude.probability,
    umbrella_or_bundled: answers.umbrella_or_bundled.probability,
    short_lived_or_trivial: answers.short_lived_or_trivial.probability,
    rewrites_unrelated_user_text:
      answers.rewrites_unrelated_user_text.probability,
  };
  return {
    provider: client.provider,
    model: client.model,
    spec_version: DREAMER_SCORE_SPEC_VERSION,
    review_score: dreamerReviewScore({
      weight: routed.weight,
      actionableQuality,
      flags,
    }),
    actionable_quality: actionableQuality,
    distribution: [...distribution],
    flags,
    cost: decisionCostOf(result),
  };
}

/**
 * The kept scores from the current spec and the model decisions run on (also
 * when its key cannot be read now); none when decisions are off.
 */
function currentScores(
  kept: Record<string, DreamerDecisionScore> | undefined,
  decisions: DreamerDecisions,
): Record<string, DreamerDecisionScore> {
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
        score.spec_version === DREAMER_SCORE_SPEC_VERSION &&
        score.provider === target.provider &&
        score.model === target.model,
    ),
  );
}

/** What the proposal changes: a handoff's brief, else its edits per file. */
function changeText(routed: Wire.Routed): string {
  if (routed.handoff) {
    const h = routed.handoff;
    return [
      `Handoff to ${h.owner === "human" ? "a person" : "a coding agent"}: ${h.title}`,
      `Problem: ${h.problem}`,
      `Recommended action: ${h.recommended_action}`,
      `Done when: ${h.done_condition}`,
    ].join("\n");
  }
  const files = [
    { path: targetOf(routed.destination), edits: routed.edits },
    ...routed.additional_files.map((file) => ({
      path: targetOf(file.destination),
      edits: file.edits,
    })),
  ];
  const references = routed.references.map(
    (reference) => `Reference file ${reference.file}:\n${reference.text}`,
  );
  return [
    ...files.flatMap(({ path, edits }) =>
      edits.map((edit) =>
        "append" in edit
          ? `In ${path}, append:\n${edit.append.text}`
          : `In ${path}, replace:\n${edit.replace.anchor}\nwith:\n${edit.replace.with}`,
      ),
    ),
    ...references,
  ].join("\n\n");
}

/** The insights the proposal rests on, and how many pieces support it. */
function evidenceText(
  routed: Wire.Routed,
  insights: ReadonlyMap<string, RunInsight>,
): string {
  const cited = routed.insight_ids.flatMap((id) => {
    const insight = insights.get(id);
    return insight
      ? [`${insight.kind}: ${insight.what}\n${insight.description}`]
      : [];
  });
  return [
    `Seen in ${routed.support.supporting} of ${routed.support.eligible} sessions.`,
    ...cited,
  ].join("\n\n");
}
