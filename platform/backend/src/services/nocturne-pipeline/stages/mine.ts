import logger from "@/logging";
import NocturneRunModel from "@/models/nocturne-run";
import { NocturneLostClaim } from "@/models/nocturne-write";
import { NocturneStoreFailed } from "../../nocturne-llm";
import { errorName } from "../../nocturne-run-support";
import { mineSession } from "../../session-upload-nocturne";
import { nocturneCore } from "../core";
import { askOf, resolveModel } from "../run/calls";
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
  limit: number;
  /** Sessions counted, by how they ended, without a review here. */
  settled?: Record<string, MinedOutcome>;
  signal: AbortSignal;
}): Promise<string[]> {
  const completed: string[] = [];
  const { run } = params;
  const { lease } = run;
  await NocturneRunModel.startMining({
    ...lease,
    sessions: params.codingSessionIds.length,
  });
  if (params.codingSessionIds.length === 0) return [];
  const settled = params.settled ?? {};
  const ask = askOf(
    await resolveModel(run.organizationId, "miner"),
    "dreamer:miner",
    { ...lease, stage: "miner" },
  );
  await pool({
    items: params.codingSessionIds,
    limit: params.limit,
    signal: params.signal,
    fn: async (codingSessionId, signal) => {
      let outcome: MinedOutcome;
      try {
        outcome =
          settled[codingSessionId] ??
          (await mineSession({ codingSessionId, ask, signal, lease }));
      } catch (error) {
        // The first lost claim stops every session in flight; a call the
        // run could not account for fails the run, not the session.
        if (
          signal.aborted ||
          error instanceof NocturneLostClaim ||
          error instanceof NocturneStoreFailed
        ) {
          throw error;
        }
        outcome = "failed";
        // The message of the error may quote the session.
        logger.warn(
          { runId: run.runId, codingSessionId, errorName: errorName(error) },
          "Nocturne run: the Miner skipped a session",
        );
      }
      // A stopping run counts nothing more; resumed, it goes through them again.
      signal.throwIfAborted();
      await NocturneRunModel.addMined({ ...lease, outcome });
      completed.push(codingSessionId);
    },
  });
  return completed;
}

// === internal ===

type MinedOutcome = "succeeded" | "skipped" | "failed";

export const MINER_CONCURRENCY = nocturneCore.minerConcurrency();
