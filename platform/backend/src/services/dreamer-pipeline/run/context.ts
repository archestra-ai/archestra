import type * as Wire from "@archestra/dreamer-rs/wire";
import DreamerRunModel, { type DreamerCalls } from "@/models/dreamer-run";
import type { DreamerRunLease } from "@/models/dreamer-write";
import { coreThresholds } from "@/services/dreamer-settings";
import type { TaskClaim } from "@/types";
import type { MinerBatchState } from "../../dreamer-miner-batch";
import { curatorDependencies } from "../stages/curate/progress";
import {
  type DoneState,
  type GrouperStage,
  type CuratorStage,
  parseRunState,
  DreamerUnknownStateError,
} from "./state";

/**
 * One attempt at the run under one claim: who runs it, its day, and what it
 * reads once per attempt.
 */
export type RunContext = {
  runId: string;
  organizationId: string;
  /** The UTC day the run started, `YYYY-MM-DD`: windows end on it. */
  now: string;
  /**
   * The worker's hold on the run, as every fenced write takes it: its claim,
   * and the claim of the run's task (the run's every checkpoint, publication
   * and failure is written only while it holds the task).
   */
  lease: DreamerRunLease;
  /**
   * Keep the run's state. Throws `DreamerLostClaim` when the run is not the
   * worker's any more, or a record the state quotes was taken back (the run
   * then starts again from its records).
   */
  checkpoint: (
    state: MinerBatchState | GrouperStage | CuratorStage,
    counted?: DreamerCalls,
  ) => Promise<void>;
  /** The organization's thresholds, as the core reads them. */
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
}): RunContext {
  const { runId, organizationId } = params;
  const lease: DreamerRunLease = {
    id: runId,
    claim: params.claim,
    task: params.task,
  };
  return {
    runId,
    organizationId,
    // The run's day, the same on every attempt.
    now: params.startedAt.toISOString().slice(0, 10),
    lease,
    checkpoint: (state, counted) =>
      DreamerRunModel.saveState({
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
      const saved = await DreamerRunModel.findLastDoneState(organizationId);
      if (saved === null) return null;
      const state = parseRunState(saved);
      if (state.stage !== "done") throw new DreamerUnknownStateError();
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
