import { pipelineVersion } from "@archestra/nocturne-rs";
import logger from "@/logging";
import CodingSessionModel from "@/models/coding-session";
import { nocturneEvidence } from "@/models/nocturne-evidence";
import NocturneRunModel from "@/models/nocturne-run";
import { NocturneLostClaim } from "@/models/nocturne-write";
import { TaskInterruptedByShutdownError } from "@/task-queue/task-interrupted-error";
import { TaskReschedule } from "@/task-queue/task-reschedule";
import type { TaskClaim, TaskHandlerContext } from "@/types";
import {
  advanceMinerBatch,
  deleteOrphanMinerBatches,
  startMinerBatch,
} from "./nocturne-miner-batch";
import { resolveModel } from "./nocturne-pipeline/run/calls";
import { type RunContext, runContext } from "./nocturne-pipeline/run/context";
import {
  NocturneUnknownStateError,
  parseRunState,
} from "./nocturne-pipeline/run/state";
import { curate } from "./nocturne-pipeline/stages/curate/stage";
import { group } from "./nocturne-pipeline/stages/group";
import { mine } from "./nocturne-pipeline/stages/mine";
import { prepare } from "./nocturne-pipeline/stages/prepare";
import { publish } from "./nocturne-pipeline/stages/publish";
import { score } from "./nocturne-pipeline/stages/score";
import {
  NocturneRunError,
  RUN_STALE_AFTER_MS,
  errorName,
  unexpectedFailure,
} from "./nocturne-run-support";

/**
 * Run, or resume, one run through the stages of `nocturne-pipeline`: mine,
 * prepare, group, curate, publish. Every write and paid model call checks the
 * worker's claim and its task's; a worker that lost them (`NocturneLostClaim`)
 * stops without a word. A failed run is marked failed with a plain error;
 * when `signal` aborts, the run stays as it is and the error is thrown, so
 * the task is queued again. Prompts and answers are never logged: they hold
 * what people did in their sessions.
 */
async function runJob(params: {
  runId: string;
  onboardingUserId?: string;
  signal?: AbortSignal;
  /** The claim of the run's task: a worker that lost it takes no run. */
  task?: TaskClaim;
}): Promise<void> {
  const signal = params.signal ?? new AbortController().signal;
  for (let restarts = 0; ; restarts++) {
    const run = await NocturneRunModel.findForJob(params.runId);
    if (!run) return;
    if (run.status === "done" || run.status === "failed") {
      return deleteOrphanBatches({ endedRunId: run.id });
    }
    if (restarts === 0) {
      // Batches of an earlier run that went stale go as soon as a run starts.
      await deleteOrphanBatches({
        organizationId: run.organizationId,
      });
    }
    // After a lost claim, only a scrubbed run is taken again: one another
    // worker holds is left to it.
    const claimed = await NocturneRunModel.claim(run.id, {
      scrubbed: restarts > 0,
      task: params.task,
    });
    // Ended between the read above and the claim: its batches go now. One
    // another worker holds is left to it.
    if (!claimed) return deleteOrphanBatches({ endedRunId: run.id });
    const { claim } = claimed;
    try {
      await attempt({
        run: runContext({
          runId: run.id,
          organizationId: run.organizationId,
          claim,
          task: params.task,
          startedAt: run.startedAt,
          onboardingUserId: params.onboardingUserId,
        }),
        saved: claimed.state,
        sessionsLimit: run.sessionsLimit,
        signal,
      });
    } catch (error) {
      if (signal.aborted || error instanceof TaskReschedule) throw error;
      // Its claim went: a retraction scrubbed the run (then it starts
      // again, when its task is still this worker's) or another worker
      // took the run or its task (then `claim` refuses it).
      if (error instanceof NocturneLostClaim) {
        if (restarts < MAX_RESTARTS) {
          logger.info(
            { runId: run.id },
            "Nocturne run: it was scrubbed or taken over; starting again if it is free",
          );
          continue;
        }
        // Only a run nobody holds: one another worker took stays its own.
        if (!(await failUnheld(run.id, params.task))) return;
        return deleteOrphanBatches({ endedRunId: run.id });
      }
      // The message of an unexpected error may quote session data or a
      // secret: only its name and code are kept.
      const message =
        error instanceof NocturneRunError
          ? error.message
          : unexpectedFailure(error);
      logger.warn({ runId: run.id, error: message }, "Nocturne run failed");
      let failed: boolean;
      try {
        failed = await NocturneRunModel.markFailed({
          id: run.id,
          error: message,
          claim,
          task: params.task,
        });
      } catch (lost) {
        // Its task went to another worker: the run is that worker's.
        if (lost instanceof NocturneLostClaim) return;
        throw lost;
      }
      // The claim went meanwhile: a retraction scrubbed the run (then it
      // starts again, as above) or another worker took it.
      if (!failed && restarts < MAX_RESTARTS) continue;
      if (!failed && !(await failUnheld(run.id, params.task))) return;
      return deleteOrphanBatches({ endedRunId: run.id });
    }
    logger.info({ runId: run.id }, "Nocturne run done");
    return deleteOrphanBatches({ endedRunId: run.id });
  }
}

/**
 * Delete the Miner batches no run waits on (`deleteOrphanMinerBatches`).
 * After an ended run, or with `retry`, while some are left, the task comes
 * back later to try again. A run another worker still holds is left alone: its task
 * taking it again would take it from that worker.
 */
async function deleteOrphanBatches(
  target: { endedRunId: string } | { organizationId: string; retry?: boolean },
): Promise<void> {
  let organizationId: string;
  if ("endedRunId" in target) {
    const run = await NocturneRunModel.findForJob(target.endedRunId);
    if (!run || (run.status !== "done" && run.status !== "failed")) return;
    organizationId = run.organizationId;
  } else {
    organizationId = target.organizationId;
  }
  let left: number;
  try {
    left = await deleteOrphanMinerBatches(organizationId);
  } catch (error) {
    logger.warn(
      { errorName: errorName(error) },
      "[nocturne] The Miner's orphaned batches could not be deleted",
    );
    left = 1;
  }
  if (left > 0 && ("endedRunId" in target || target.retry)) {
    throw new TaskReschedule(new Date(Date.now() + ORPHAN_SWEEP_MS));
  }
}

/** One attempt under one claim, from the state the run saved. */
async function attempt(params: {
  run: RunContext;
  saved: Record<string, unknown> | null;
  sessionsLimit: number | null;
  signal: AbortSignal;
}): Promise<void> {
  const { run, signal } = params;
  const { lease } = run;
  let state = params.saved === null ? null : parseRunState(params.saved);
  if (state?.stage === "done") throw new NocturneUnknownStateError();
  // A restored state is checked, as a checkpoint checks it, before any of
  // its prompts is sent again: evidence taken back since it was saved
  // (and not scrubbed with it) never reaches a model.
  if (state && state.stage !== "miner") await run.checkpoint(state);
  if (!state) {
    // Evidence retracted since the last run leaves before anything is
    // read or mined.
    await nocturneEvidence.reconcile(run.organizationId);
    const sessions = await CodingSessionModel.findForRun(
      run.organizationId,
      params.sessionsLimit,
      run.onboardingUserId,
    );
    const codingSessionIds = sessions.map(({ id }) => id);
    // Onboarding should finish during the first visit, without waiting
    // for the provider's asynchronous batch window.
    const batch =
      run.onboardingUserId !== undefined
        ? null
        : await startMinerBatch({
            organizationId: run.organizationId,
            sessions: codingSessionIds,
            lease,
            signal,
          });
    if (batch) {
      await NocturneRunModel.startMining({
        ...lease,
        sessions: codingSessionIds.length,
      });
      state = batch;
      await run.checkpoint(state);
    } else {
      await mine({ run, codingSessionIds, signal });
      state = await prepare({ run, codingSessionIds });
      await run.checkpoint(state);
    }
  }
  if (state.stage === "miner") {
    const batch = state;
    const step = await advanceMinerBatch({
      organizationId: run.organizationId,
      lease,
      state: batch,
      save: (counted) => run.checkpoint(batch, counted),
      heartbeat: () => NocturneRunModel.touch(lease),
      signal,
    });
    if (!step.done) throw new TaskReschedule(step.at);
    // What the batches did not review, the Miner's own calls do; a
    // session whose batch may still run, or one the stage reviewed in
    // full, is not reviewed again.
    const { sessions } = batch.minerBatch;
    await mine({
      run,
      codingSessionIds: sessions,
      settled: step.settled,
      signal,
    });
    state = await prepare({ run, codingSessionIds: sessions });
    if (step.notice) state.notices = [step.notice];
    await run.checkpoint(state);
  }
  const curating =
    state.stage === "grouper" ? await group({ run, state, signal }) : state;
  let notice: string | null = null;
  if (curating.insights.length > 0) {
    ({ notice } = await curate({
      run,
      state: curating,
      chat: {
        ...(await resolveModel(run.organizationId, "run")),
        source: "dreamer:run",
        run: { ...run.lease, stage: "curator" },
      },
      signal,
    }));
  }
  await score({ run, state: curating, signal });
  await publish({
    run,
    state: curating,
    notice:
      [...(curating.notices ?? []), ...(notice ? [notice] : [])].join("; ") ||
      null,
  });
}

/** After the first upload, wait for the organization's current run to finish. */
export async function handleNocturneOnboarding(
  payload: Record<string, unknown>,
  context: TaskHandlerContext,
): Promise<void> {
  const { organizationId, userId } = payload;
  if (typeof organizationId !== "string" || typeof userId !== "string") {
    throw new Error("Missing onboarding owner");
  }
  const run = await NocturneRunModel.createIfIdle({
    organizationId,
    startedByUserId: userId,
    pipelineVersion: pipelineVersion(),
    sessionsLimit: 100,
    staleAfterMs: RUN_STALE_AFTER_MS,
    onboardingTaskId: context.taskId,
    task: context.claim,
  });
  if (!run) throw new TaskReschedule(new Date(Date.now() + 30_000));
  await executeRun(run.id, context, userId);
}

/**
 * The `nocturne_run_v2` task: run, or resume, one run. The run reports its
 * own failure; a shutdown hands the task back, and the next attempt resumes
 * the run from the state it saved. With an organization in place of a run,
 * only delete the Miner batches its deleted runs left (`nocturneEvidence.clean`).
 */
export async function handleNocturneRun(
  payload: Record<string, unknown>,
  context: TaskHandlerContext,
): Promise<void> {
  if (typeof payload.organizationId === "string") {
    return deleteOrphanBatches({
      organizationId: payload.organizationId,
      retry: true,
    });
  }
  if (typeof payload.runId !== "string") throw new Error("Missing runId");
  await executeRun(payload.runId, context);
}

async function executeRun(
  runId: string,
  context: TaskHandlerContext,
  onboardingUserId?: string,
) {
  try {
    await runJob({
      runId,
      onboardingUserId,
      signal: context.shutdownSignal,
      task: context.claim,
    });
  } catch (error) {
    if (context.shutdownSignal?.aborted) {
      throw new TaskInterruptedByShutdownError();
    }
    throw error;
  }
}

// === internal ===

/** Starts over after a retraction scrubbed the run, before it gives up. */
const MAX_RESTARTS = 3;
/** How often an ended run's task tries again to delete orphaned batches. */
const ORPHAN_SWEEP_MS = 60 * 60_000;

/**
 * Fail the run only while no worker holds it: one another worker took stays
 * its own. False when the task went to another worker meanwhile.
 */
async function failUnheld(
  runId: string,
  task: TaskClaim | undefined,
): Promise<boolean> {
  try {
    await NocturneRunModel.markFailed({
      id: runId,
      error: "The run kept losing the evidence it read",
      claim: null,
      task,
    });
    return true;
  } catch (error) {
    if (error instanceof NocturneLostClaim) return false;
    throw error;
  }
}
