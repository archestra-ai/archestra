import logger from "@/logging";
import DreamerRunModel from "@/models/dreamer-run";
import { DreamerLostClaim } from "@/models/dreamer-write";
import { errorName } from "../../dreamer-run-support";
import { mineSession } from "../../session-upload-dreamer";
import { type Ask, askOf, resolveModel } from "../run/calls";
import type { RunContext } from "../run/context";
import { pool } from "../run/pool";

/**
 * The Miner goes through each session the run took, a few at a time, and
 * writes the records of what it did not review yet. A stopped run that
 * resumes goes through them again: a piece reviewed before costs no call.
 * A session whose review fails keeps the records it had, and the run goes
 * on without the rest of it.
 */
export async function mine(params: {
  run: RunContext;
  codingSessionIds: string[];
  /** Sessions counted, by how they ended, without a review here. */
  settled?: Record<string, MinedOutcome>;
  signal: AbortSignal;
}): Promise<void> {
  const { run } = params;
  const { lease } = run;
  await DreamerRunModel.startMining({
    ...lease,
    sessions: params.codingSessionIds.length,
  });
  if (params.codingSessionIds.length === 0) return;
  const settled = params.settled ?? {};
  const resolved = askOf(
    await resolveModel(run.organizationId, "miner"),
    "dreamer:miner",
  );
  // A worker that lost the run pays for no more reviews: each call is
  // admitted first, and the first loss stops every session in flight.
  const ask: Ask = async (call) => {
    await DreamerRunModel.admit(lease);
    const answer = await resolved(call);
    await DreamerRunModel.addCall({
      ...lease,
      stage: "miner",
      usage: answer.usage,
    });
    return answer;
  };
  await pool({
    items: params.codingSessionIds,
    limit: MINER_CONCURRENCY,
    signal: params.signal,
    fn: async (codingSessionId, signal) => {
      let outcome: MinedOutcome;
      try {
        outcome =
          settled[codingSessionId] ??
          (await mineSession({ codingSessionId, ask, signal, lease }));
      } catch (error) {
        if (signal.aborted || error instanceof DreamerLostClaim) throw error;
        outcome = "failed";
        // The message of the error may quote the session.
        logger.warn(
          { runId: run.runId, codingSessionId, errorName: errorName(error) },
          "Dreamer run: the Miner skipped a session",
        );
      }
      await DreamerRunModel.addMined({ ...lease, outcome });
    },
  });
}

// === internal ===

type MinedOutcome = "succeeded" | "skipped" | "failed";

/** Sessions the Miner goes through at once. */
const MINER_CONCURRENCY = 4;
