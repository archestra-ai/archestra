import type * as Wire from "@archestra/nocturne-rs/wire";
import NocturneRunModel, { type NocturneCalls } from "@/models/nocturne-run";
import type { NocturneRunLease } from "@/models/nocturne-write";
import { coreThresholds } from "@/services/nocturne-settings";
import type { TaskClaim } from "@/types";
import { curatorDependencies } from "../stages/curate/progress";
import {
  type DoneState,
  parseRunState,
  NocturneUnknownStateError,
  type RunState,
} from "./state";

/**
 * One attempt at the run under one claim: who runs it, its day, and what it
 * reads once per attempt.
 */
export type RunContext = {
  runId: string;
  onboardingUserId?: string;
  organizationId: string;
  /** The UTC day the run started, `YYYY-MM-DD`: windows end on it. */
  now: string;
  /**
   * The worker's hold on the run, as every fenced write takes it: its claim,
   * and the claim of the run's task (the run's every checkpoint, publication
   * and failure is written only while it holds the task).
   */
  lease: NocturneRunLease;
  /**
   * Keep the run's state. Throws `NocturneLostClaim` when the run is not the
   * worker's any more, or a record the state quotes was taken back (the run
   * then starts again from its records).
   */
  checkpoint: (
    state: Exclude<RunState, DoneState>,
    counted?: NocturneCalls,
  ) => Promise<void>;
  thresholds: () => Promise<Wire.Thresholds>;
  /** The state of the organization's last finished run, or null before the first. */
  lastDone: () => Promise<DoneState | null>;
};

export function runContext(params: {
  runId: string;
  organizationId: string;
  claim: string;
  task?: TaskClaim;
  startedAt: Date;
  onboardingUserId?: string;
}): RunContext {
  const { runId, organizationId } = params;
  const lease = { id: runId, claim: params.claim, task: params.task };
  return {
    runId,
    organizationId,
    onboardingUserId: params.onboardingUserId,
    // The run's day, the same on every attempt.
    now: params.startedAt.toISOString().slice(0, 10),
    lease,
    checkpoint: (state, counted) =>
      NocturneRunModel.saveState({
        ...lease,
        state,
        records:
          "evidence" in state
            ? [
                ...Object.keys(state.evidence),
                ...(state.stage === "curator"
                  ? curatorDependencies(state.curator)
                  : []),
              ]
            : [],
        counted,
      }),
    thresholds: once(() => coreThresholds(organizationId)),
    lastDone: once(async () => {
      const saved = await NocturneRunModel.findLastDoneState(organizationId);
      if (saved === null) return null;
      const state = parseRunState(saved);
      if (state.stage !== "done") throw new NocturneUnknownStateError();
      return state;
    }),
  };
}

// === internal ===

function once<T>(read: () => Promise<T>): () => Promise<T> {
  let read$: Promise<T> | undefined;
  return () => {
    read$ ??= read();
    return read$;
  };
}
