import type * as Wire from "@archestra/nocturne-rs/wire";
import type { NocturneTriage } from "@archestra/shared/nocturne";
import type { DecisionFailure } from "@/decisions/transport";
import type { NocturneRunLease } from "@/models/nocturne-write";
import {
  type NocturneDecisionClient,
  decisionCostOf,
} from "./nocturne-decisions";
import { nocturneCore } from "./nocturne-pipeline/core";

/**
 * What the pre-Miner triage decides for one review of a piece (the nocturne
 * core's `PieceTriage`):
 * - `private`: skip it as the Miner skips a private piece; nothing is kept.
 * - `low_signal`: no Miner call; the piece gets an empty record.
 * - `mine`: the Miner reviews it, as without triage.
 * `asked` is false when a kept triage of the same text, spec, model and
 * threshold was reused, so it need not be saved again.
 */
export type PieceTriage = Wire.PieceTriage;

/**
 * Triage the text the Miner would read (`rendered`) as the nocturne core plans
 * and settles it: reuse `kept` when it was asked of the same text under the
 * same identity, mine a text past the triage's limit unasked, else ask once.
 * A failed call or a malformed answer mines. With `mayLeaveEmpty` false (the
 * piece has findings an empty record would erase), low signal mines too.
 */
export async function triagePiece(params: {
  client: NocturneDecisionClient;
  rendered: string;
  renderVersion: string;
  kept: NocturneTriage | undefined;
  mayLeaveEmpty: boolean;
  lease: NocturneRunLease;
  signal: AbortSignal;
}): Promise<PieceTriage> {
  const { client } = params;
  const plan = nocturneCore.triagePlan({
    provider: client.provider,
    model: client.model,
    render_version: params.renderVersion,
    rendered: params.rendered,
    kept: params.kept ?? null,
    may_leave_empty: params.mayLeaveEmpty,
  });
  if (plan.kind === "decided") return plan.piece;
  // A stopping worker starts no paid call.
  params.signal.throwIfAborted();
  const result = await client.ask({
    questions: plan.questions,
    state: plan.state,
    lease: params.lease,
    signal: params.signal,
  });
  // A stopping run keeps no answer it never got.
  if (!result.ok) params.signal.throwIfAborted();
  return nocturneCore.triageSettle({
    identity: plan.identity,
    may_leave_empty: params.mayLeaveEmpty,
    answer: result.ok
      ? {
          answered: { answers: result.value, cost: decisionCostOf(result) },
        }
      : { unanswered: unansweredCall(result.failure) },
  });
}

/** A failed call's reason: an HTTP failure keeps its status and detail, when it has them. */
function unansweredCall(failure: DecisionFailure): Wire.UnansweredCall {
  switch (failure.reason) {
    case "http":
      return {
        reason: failure.reason,
        ...(failure.status !== null && { status: failure.status }),
        ...(failure.detail !== undefined && { detail: failure.detail }),
      };
    default:
      return { reason: failure.reason };
  }
}
