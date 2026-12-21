import { createHash } from "node:crypto";
import type { DreamerTriage } from "@archestra/shared/dreamer";
import {
  DREAMER_TRIAGE_MAX_CHARS,
  DREAMER_TRIAGE_QUESTIONS,
  DREAMER_TRIAGE_SPEC_VERSION,
  type DreamerTriageState,
  dreamerTriageSkipThreshold,
  dreamerTriageVerdict,
  exceedsChars,
} from "@archestra/shared/dreamer-decisions";
import type { DecisionFailure } from "@/decisions/transport";
import type { DreamerRunLease } from "@/models/dreamer-write";
import {
  type DreamerDecisionClient,
  decisionCostOf,
} from "./dreamer-decisions";

/**
 * What the pre-Miner triage decides for one review of a piece:
 * - `private`: skip it as the Miner skips a private piece; nothing is kept.
 * - `low_signal`: no Miner call; the piece gets an empty record.
 * - `mine`: the Miner reviews it, as without triage.
 * `asked` is false when a kept triage of the same text, spec and model was
 * reused, so it need not be saved again.
 */
export type PieceTriage =
  | { verdict: "private" }
  | { verdict: "low_signal" | "mine"; triage: DreamerTriage; asked: boolean };

/**
 * Triage the text the Miner would read (`rendered`): reuse `kept` when it
 * was asked of the same text under the same spec, model and threshold, else
 * ask once. A failed call or a malformed answer mines; so does a text past
 * `DREAMER_TRIAGE_MAX_CHARS`, unasked. With `mayLeaveEmpty` false (the piece
 * has findings an empty record would erase), low signal mines too.
 */
export async function triagePiece(params: {
  client: DreamerDecisionClient;
  rendered: string;
  renderVersion: string;
  kept: DreamerTriage | undefined;
  mayLeaveEmpty: boolean;
  lease: DreamerRunLease;
  signal: AbortSignal;
}): Promise<PieceTriage> {
  const { client } = params;
  const identity = {
    provider: client.provider,
    model: client.model,
    specVersion: DREAMER_TRIAGE_SPEC_VERSION,
    renderVersion: params.renderVersion,
    skipThreshold: dreamerTriageSkipThreshold(client.provider),
    contentHash: createHash("sha256").update(params.rendered).digest("hex"),
  } satisfies Partial<DreamerTriage>;
  const kept = params.kept;
  if (kept && sameIdentity(kept, identity)) {
    return settle(kept, false, params.mayLeaveEmpty);
  }

  if (exceedsChars(params.rendered, DREAMER_TRIAGE_MAX_CHARS)) {
    return settle(
      {
        ...identity,
        outcome: { kind: "oversized" },
        probabilities: null,
        cost: null,
      },
      true,
      params.mayLeaveEmpty,
    );
  }
  const state: DreamerTriageState = { transcript: params.rendered };
  // A stopping worker starts no paid call.
  params.signal.throwIfAborted();
  const result = await client.ask({
    questions: DREAMER_TRIAGE_QUESTIONS,
    state,
    lease: params.lease,
    signal: params.signal,
  });
  if (!result.ok) {
    // A stopping run keeps no answer it never got.
    params.signal.throwIfAborted();
    return settle(
      {
        ...identity,
        outcome: unansweredOutcome(result.failure),
        probabilities: null,
        cost: null,
      },
      true,
      params.mayLeaveEmpty,
    );
  }
  const probabilities = {
    friction: result.value.friction.probability,
    chore: result.value.chore.probability,
    sensitive: result.value.sensitive.probability,
  };
  const verdict = dreamerTriageVerdict(probabilities, identity.skipThreshold);
  if (verdict === "private") return { verdict };
  return settle(
    {
      ...identity,
      outcome: { kind: verdict },
      probabilities,
      cost: decisionCostOf(result),
    },
    true,
    params.mayLeaveEmpty,
  );
}

// === internal ===

function sameIdentity(
  kept: DreamerTriage,
  identity: Omit<DreamerTriage, "outcome" | "probabilities" | "cost">,
): boolean {
  return (
    kept.provider === identity.provider &&
    kept.model === identity.model &&
    kept.specVersion === identity.specVersion &&
    kept.renderVersion === identity.renderVersion &&
    kept.skipThreshold === identity.skipThreshold &&
    kept.contentHash === identity.contentHash
  );
}

/** A failed call's outcome: an HTTP failure keeps its status and detail, when it has them. */
function unansweredOutcome(
  failure: DecisionFailure,
): Extract<DreamerTriage["outcome"], { kind: "unanswered" }> {
  switch (failure.reason) {
    case "http":
      return {
        kind: "unanswered",
        reason: failure.reason,
        ...(failure.status !== null && { status: failure.status }),
        ...(failure.detail !== undefined && { detail: failure.detail }),
      };
    default:
      return { kind: "unanswered", reason: failure.reason };
  }
}

function settle(
  triage: DreamerTriage,
  asked: boolean,
  mayLeaveEmpty: boolean,
): PieceTriage {
  switch (triage.outcome.kind) {
    case "low_signal":
      return mayLeaveEmpty
        ? { verdict: "low_signal", triage, asked }
        : {
            verdict: "mine",
            triage: { ...triage, outcome: { kind: "mine" } },
            asked,
          };
    case "mine":
    case "oversized":
    case "unanswered":
      return { verdict: "mine", triage, asked };
  }
}
