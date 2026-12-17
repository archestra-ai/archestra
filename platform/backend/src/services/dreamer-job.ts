import { randomUUID } from "node:crypto";
import {
  grouperApply,
  grouperFinish,
  grouperNextCall,
  grouperStart,
  lanesPlan,
  lanesReconcile,
  recordEntries,
} from "@archestra/dreamer-rs";
import { createDirectLLMModel } from "@/clients/llm-client";
import { embedBatchRaw } from "@/knowledge-base/embedder";
import { EmbeddingModelNotConfigured } from "@/knowledge-base/errors";
import { resolveApiKeyFromChatApiKey } from "@/knowledge-base/kb-llm-client";
import logger from "@/logging";
import CodingSessionModel from "@/models/coding-session";
import {
  type DreamerEvidenceVersion,
  dreamerEvidence,
  evidenceVersionOf,
} from "@/models/dreamer-evidence";
import DreamerInsightModel from "@/models/dreamer-insight";
import DreamerRecordModel from "@/models/dreamer-record";
import DreamerRunModel from "@/models/dreamer-run";
import { DreamerLostClaim, type DreamerRunLease } from "@/models/dreamer-write";
import { enqueueDreamerRun } from "@/services/dreamer";
import { canonicalRepoOf } from "@/services/dreamer-canonical-repo";
import {
  type CoreInsightQuote,
  type CuratorInsight,
  type CuratorProgress,
  curatorDependencies,
  curatorPublication,
  runCuratorStage,
} from "@/services/dreamer-curator";
import type { CuratorChatParams } from "@/services/dreamer-curator-agent";
import { type DreamerPrompt, dreamerChatTurn } from "@/services/dreamer-llm";
import {
  advanceMinerBatch,
  deleteOrphanMinerBatches,
  isMinerBatchState,
  type MinerBatchState,
  startMinerBatch,
} from "@/services/dreamer-miner-batch";
import {
  DreamerRunError,
  serialized,
  unexpectedFailure,
} from "@/services/dreamer-run-support";
import {
  coreThresholds,
  resolveDreamerModel,
} from "@/services/dreamer-settings";
import {
  type MinerAsk,
  MinerModelError,
  mineSession,
  resolveMiner,
} from "@/services/session-upload-dreamer";
import { TaskInterruptedByShutdownError } from "@/task-queue/task-interrupted-error";
import { TaskReschedule } from "@/task-queue/task-reschedule";
import type { TaskClaim, TaskHandlerContext } from "@/types";
import type {
  DreamerInsightKind,
  DreamerInsightQuote,
  DreamerPromptHash,
  DreamerRunStage,
} from "@/types/dreamer";
import {
  defaultMaxOutputTokens,
  resolveModelOutputBudget,
} from "@/utils/llm-resolution";

/**
 * The dreamer job: one run over each person's newest uploaded sessions (all,
 * when the run names no number). The Rust core (`@archestra/dreamer-rs`)
 * builds the prompts and applies the answers; this class loads the records,
 * makes the model calls and stores the result.
 *
 * 0. Evidence retracted since the last run leaves first. Then the Miner
 *    reviews the run's sessions, four at a time, and writes their records.
 *    Uploading a session does not review it: only a run does.
 * 1. The Grouper puts the tasks and problems no earlier run went through
 *    into insights. The core plans its lanes (`lanesPlan`): one repository
 *    (or the entries of none) with its active insights, split by embedding
 *    when they exceed the prompt budget. Lanes run side by side, each one
 *    call at a time; `lanesReconcile` merges them. Earlier insights keep
 *    their ids; a new one gets its id from the job.
 * 2. The Curator: an agent per scope (a repository at a pinned commit, or a
 *    person's own setup) proposes changes through the core's sink, which
 *    grounds, budgets and routes each one (`dreamer-curator.ts`).
 * 3. Insights, lessons and proposals are stored in one transaction, each
 *    proposal with its support measured against every eligible piece of the
 *    window and the citations it was made from.
 *
 * The run is the worker's while it holds its claim and its task's: every
 * write of the job checks both in its own transaction, and so does the job
 * before every model call it pays for; a worker that lost them
 * (`DreamerLostClaim`) stops without a word. The core's state is saved on
 * the run after every answer, so a run whose worker stopped resumes where
 * it was, once the evidence its state quotes is found still standing.
 * Prompts and answers are never logged: they hold what people did in their
 * sessions.
 */
class DreamerJob {
  /**
   * Run, or resume, the run. A run that fails is marked failed with a plain
   * error. When `signal` aborts (the worker shuts down), the run stays as it
   * is and the error is thrown, so the task is queued again.
   */
  async run(params: {
    runId: string;
    signal?: AbortSignal;
    /** The claim of the run's task: a worker that lost it takes no run. */
    task?: TaskClaim;
  }): Promise<void> {
    const signal = params.signal ?? new AbortController().signal;
    for (let restarts = 0; ; restarts++) {
      const run = await DreamerRunModel.findForJob(params.runId);
      if (!run) return;
      if (run.status === "done" || run.status === "failed") {
        return this.deleteOrphanBatches({ endedRunId: run.id });
      }
      if (restarts === 0) {
        // Batches of an earlier run that went stale go as soon as a run starts.
        await this.deleteOrphanBatches({
          organizationId: run.organizationId,
        });
      }
      // After a lost claim, only a scrubbed run is taken again: one another
      // worker holds is left to it.
      const claimed = await DreamerRunModel.claim(run.id, {
        scrubbed: restarts > 0,
        task: params.task,
      });
      if (!claimed) return;
      const { claim } = claimed;
      const scope: RunScope = {
        runId: run.id,
        claim,
        task: params.task,
        organizationId: run.organizationId,
        // The run's day, the same on every attempt: windows end on it.
        now: run.startedAt.toISOString().slice(0, 10),
      };
      try {
        await this.attempt({
          scope,
          saved: claimed.state,
          sessionsLimit: run.sessionsLimit,
          signal,
        });
      } catch (error) {
        if (signal.aborted || error instanceof TaskReschedule) throw error;
        // Its claim went: a retraction scrubbed the run (then it starts
        // again, when its task is still this worker's) or another worker
        // took the run or its task (then `claim` refuses it).
        if (error instanceof DreamerLostClaim) {
          if (restarts < MAX_RESTARTS) {
            logger.info(
              { runId: run.id },
              "Dreamer run: it was scrubbed or taken over; starting again if it is free",
            );
            continue;
          }
          // Only a run nobody holds: one another worker took stays its own.
          if (!(await failUnheld(run.id, params.task))) return;
          return this.deleteOrphanBatches({ endedRunId: run.id });
        }
        // The message of an unexpected error may quote session data or a
        // secret: only its name and code are kept.
        const message =
          error instanceof DreamerRunError
            ? error.message
            : unexpectedFailure(error);
        logger.warn({ runId: run.id, error: message }, "Dreamer run failed");
        let failed: boolean;
        try {
          failed = await DreamerRunModel.markFailed({
            id: run.id,
            error: message,
            claim,
            task: params.task,
          });
        } catch (lost) {
          // Its task went to another worker: the run is that worker's.
          if (lost instanceof DreamerLostClaim) return;
          throw lost;
        }
        // The claim went meanwhile: a retraction scrubbed the run (then it
        // starts again, as above) or another worker took it.
        if (!failed && restarts < MAX_RESTARTS) continue;
        if (!failed && !(await failUnheld(run.id, params.task))) return;
        return this.deleteOrphanBatches({ endedRunId: run.id });
      }
      logger.info({ runId: run.id }, "Dreamer run done");
      return this.deleteOrphanBatches({ endedRunId: run.id });
    }
  }

  /**
   * Delete the Miner batches no run waits on (`deleteOrphanMinerBatches`).
   * After an ended run, while some are left, its task comes back later to
   * try again. A run another worker still holds is left alone: its task
   * taking it again would take it from that worker.
   */
  private async deleteOrphanBatches(
    target: { endedRunId: string } | { organizationId: string },
  ): Promise<void> {
    let organizationId: string;
    if ("endedRunId" in target) {
      const run = await DreamerRunModel.findForJob(target.endedRunId);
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
        { errorName: error instanceof Error ? error.name : typeof error },
        "[dreamer] The Miner's orphaned batches could not be deleted",
      );
      left = 1;
    }
    if (left > 0 && "endedRunId" in target) {
      throw new TaskReschedule(new Date(Date.now() + ORPHAN_SWEEP_MS));
    }
  }

  /** One attempt under one claim, from the state the run saved. */
  private async attempt(params: {
    scope: RunScope;
    saved: Record<string, unknown> | null;
    sessionsLimit: number | null;
    signal: AbortSignal;
  }): Promise<void> {
    const { scope, signal } = params;
    const lease = leaseOf(scope);
    // Throws `DreamerLostClaim` when the run is not the worker's any more,
    // or a record the state quotes was taken back (the run then starts
    // again from its records).
    const checkpoint = async (
      state: JobState | MinerBatchState,
      addTokens?: { inputTokens: number; outputTokens: number },
    ) => {
      await DreamerRunModel.saveState({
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
        addTokens,
      });
    };
    let state: JobState | MinerBatchState | null =
      isJobState(params.saved) || isMinerBatchState(params.saved)
        ? params.saved
        : null;
    // The pure Curator of an older job kept its own state as a string: the
    // Curator's stage starts over, on the insights the Grouper left.
    if (
      state?.stage === "curator" &&
      typeof (state as { curator?: unknown }).curator === "string"
    ) {
      state = { ...state, curator: undefined };
    }
    // A restored state is checked, as a checkpoint checks it, before any of
    // its prompts is sent again: evidence taken back since it was saved
    // (and not scrubbed with it) never reaches a model.
    if (state && state.stage !== "miner") await checkpoint(state);
    if (!state) {
      // A run an earlier version stopped mid-stage restarts its Grouper:
      // its sessions were mined already.
      const legacy = isLegacyState(params.saved);
      // Evidence retracted since the last run (also by an older worker)
      // leaves before anything is read or mined.
      await dreamerEvidence.reconcile(scope.organizationId);
      const sessions = await CodingSessionModel.findForRun(
        scope.organizationId,
        params.sessionsLimit,
      );
      const codingSessionIds = sessions.map(({ id }) => id);
      const batch = legacy
        ? null
        : await minerModel(() =>
            startMinerBatch({
              organizationId: scope.organizationId,
              sessions: codingSessionIds,
              lease,
            }),
          );
      if (batch) {
        await DreamerRunModel.startMining({
          ...lease,
          sessions: codingSessionIds.length,
        });
        state = batch;
        await checkpoint(state);
      } else {
        if (!legacy) await this.mine({ scope, codingSessionIds, signal });
        state = await this.prepare({ scope, codingSessionIds });
        await checkpoint(state);
      }
    }
    if (state.stage === "miner") {
      const batch = state;
      const step = await minerModel(() =>
        advanceMinerBatch({
          organizationId: scope.organizationId,
          lease,
          state: batch,
          save: (addTokens) => checkpoint(batch, addTokens),
          heartbeat: () => DreamerRunModel.touch(lease),
          signal,
        }),
      );
      if (!step.done) throw new TaskReschedule(step.at);
      // What the batches did not review, the Miner's own calls do; a
      // session whose batch may still run, or one the stage reviewed in
      // full, is not reviewed again.
      const { sessions } = batch.minerBatch;
      await this.mine({
        scope,
        codingSessionIds: sessions,
        settled: step.settled,
        signal,
      });
      state = await this.prepare({ scope, codingSessionIds: sessions });
      if (step.notice) state.notices = [step.notice];
      await checkpoint(state);
    }
    const curating =
      state.stage === "grouper"
        ? await this.group({ scope, state, checkpoint, signal })
        : state;
    let notice: string | null = null;
    if (curating.insights.length > 0) {
      ({ notice } = await runCuratorStage({
        run: scope,
        state: curating,
        chat: await resolveChat(scope.organizationId, "run"),
        checkpoint: () => checkpoint(curating),
        signal,
      }));
    }
    await this.save({
      scope,
      state: curating,
      notice:
        [...(curating.notices ?? []), ...(notice ? [notice] : [])].join("; ") ||
        null,
    });
  }

  /**
   * The Miner goes through each session the run took, a few at a time, and
   * writes the records of what it did not review yet. A stopped run that
   * resumes goes through them again: a piece reviewed before costs no call.
   * A session whose review fails keeps the records it had, and the run goes
   * on without the rest of it.
   */
  private async mine(params: {
    scope: RunScope;
    codingSessionIds: string[];
    /** Sessions counted, by how they ended, without a review here. */
    settled?: Record<string, "succeeded" | "skipped" | "failed">;
    signal: AbortSignal;
  }): Promise<void> {
    const { scope } = params;
    const lease = leaseOf(scope);
    await DreamerRunModel.startMining({
      ...lease,
      sessions: params.codingSessionIds.length,
    });
    if (params.codingSessionIds.length === 0) return;
    const settled = params.settled ?? {};
    const resolved = await minerModel(() => resolveMiner(scope.organizationId));
    // A worker that lost the run pays for no more reviews: each call is
    // admitted first, and the first loss stops every session in flight.
    const stop = new AbortController();
    const signal = AbortSignal.any([params.signal, stop.signal]);
    let lost: DreamerLostClaim | undefined;
    const ask: MinerAsk = async (call) => {
      await DreamerRunModel.admit(lease);
      const answer = await resolved(call);
      await DreamerRunModel.addTokens({
        ...lease,
        stage: "miner",
        usage: answer.usage,
      });
      return answer;
    };
    const queue = [...params.codingSessionIds];
    const review = async (codingSessionId: string) => {
      let outcome: "succeeded" | "skipped" | "failed";
      try {
        outcome =
          settled[codingSessionId] ??
          (await mineSession({ codingSessionId, ask, signal, lease }));
      } catch (error) {
        if (signal.aborted || error instanceof DreamerLostClaim) throw error;
        outcome = "failed";
        // The message of the error may quote the session.
        logger.warn(
          {
            runId: scope.runId,
            codingSessionId,
            errorName: error instanceof Error ? error.name : typeof error,
          },
          "Dreamer run: the Miner skipped a session",
        );
      }
      await DreamerRunModel.addMined({ ...lease, outcome });
    };
    const worker = async () => {
      for (
        let codingSessionId = queue.shift();
        codingSessionId !== undefined && !lost;
        codingSessionId = queue.shift()
      ) {
        try {
          await review(codingSessionId);
        } catch (error) {
          // A sibling's loss aborted this one: the loss is what ends the run.
          if (lost && signal.aborted && !params.signal.aborted) return;
          if (!(error instanceof DreamerLostClaim)) throw error;
          lost ??= error;
          queue.length = 0;
          stop.abort();
        }
      }
    };
    await Promise.all(Array.from({ length: MINER_CONCURRENCY }, worker));
    if (lost) throw lost;
  }

  /**
   * The Grouper's start: the entries of the run's records, split into those
   * earlier runs went through and the unseen ones, the active insights with
   * the records of their entries, and the core's lane plan, each lane with
   * its own state.
   */
  private async prepare(params: {
    scope: RunScope;
    codingSessionIds: string[];
  }): Promise<GrouperStage> {
    const { scope } = params;
    const { organizationId } = scope;
    const stored = await DreamerInsightModel.findForJob(organizationId);
    const sampled = await DreamerRecordModel.findForJob(organizationId, {
      codingSessionIds: params.codingSessionIds,
    });
    const sampledIds = new Set(sampled.map(({ id }) => id));

    const refs: Record<string, EntryRef> = {};
    const byRef = new Map<string, string>();
    const entries: CoreEntry[] = [];
    const fromSample = new Set<string>();
    const add = (records: typeof sampled) => {
      for (const record of records) {
        const canonical = canonicalRepoOf(record.repo);
        const made = JSON.parse(
          recordEntries(
            JSON.stringify({
              tasks: record.tasks.map((task) => ({
                id: task.id,
                did: task.did,
                skill: task.skill ?? "",
                steps: task.steps,
                content_hash: task.contentHash ?? "",
              })),
              problems: record.problems.map((problem) => ({
                id: problem.id,
                what: problem.what,
                quote: problem.quote ?? "",
                skill: problem.skill ?? "",
                needed: problem.needed ?? "",
                content_hash: problem.contentHash ?? "",
              })),
            }),
            JSON.stringify({
              session: record.sessionId,
              day: record.day,
              repo: record.repo,
              ...(canonical === null ? {} : { canonical_repo: canonical }),
              person: record.userId,
            }),
          ),
        ) as CoreEntry[];
        // The core lists the tasks, then the problems.
        const local = [...record.tasks, ...record.problems];
        made.forEach((entry, k) => {
          // `<first 8 characters of the session>:<id>`; two sessions that
          // start alike get a number.
          let id = entry.id;
          for (let n = 2; id in refs; n++) {
            id = `${entry.id.split(":")[0]}~${n}:${local[k].id}`;
          }
          const ref = {
            recordId: record.id,
            entryId: local[k].id,
            contentHash: local[k].contentHash ?? "",
          };
          refs[id] = ref;
          byRef.set(linkKey(ref), id);
          const promptHashes = local[k].promptHashes ?? [];
          entries.push({
            ...entry,
            id,
            ...(promptHashes.length > 0 ? { prompt_hashes: promptHashes } : {}),
          });
          if (sampledIds.has(record.id)) fromSample.add(id);
        });
      }
    };
    add(sampled);

    // The lanes are planned from where and when each insight's records are,
    // before any record but the sampled ones is read: the records of an
    // insight the window archives are never read in full. One with no
    // record left is not grouped into: it goes with the run's publication.
    const places = new Map(
      (
        await DreamerRecordModel.findPlaces(organizationId, [
          ...new Set(
            stored.flatMap((insight) =>
              insight.entries.map(({ recordId }) => recordId),
            ),
          ),
        ])
      ).map((place) => [place.id, place]),
    );
    const located = stored.flatMap((insight) => {
      const of = insight.entries.flatMap(
        (ref) => places.get(ref.recordId) ?? [],
      );
      const newest = of
        .map((place) => place.day)
        .sort()
        .at(-1);
      if (newest === undefined) return [];
      const repos = new Set(of.map((place) => canonicalRepoOf(place.repo)));
      return [
        {
          insight,
          canonical_repo: repos.size === 1 ? [...repos][0] : null,
          newest_day: newest,
        },
      ];
    });
    const grouped = new Set(
      stored.flatMap((insight) => insight.entries.map(linkKey)),
    );
    const seen = seenOf(
      await DreamerRunModel.findLastDoneState(organizationId),
    );
    const unseen = entries.filter(
      (entry) =>
        fromSample.has(entry.id) &&
        !grouped.has(linkKey(refs[entry.id])) &&
        !seen.has(refs[entry.id]),
    );

    const plan = await planLanes({
      scope,
      unseen,
      insights: located.map(({ insight, canonical_repo, newest_day }) => ({
        id: insight.id,
        what: insight.what,
        description: insight.description,
        canonical_repo,
        newest_day,
      })),
    });
    const archived = new Set(plan.archived);
    const active = located
      .map(({ insight }) => insight)
      .filter((insight) => !archived.has(insight.id));
    const members = [
      ...new Set(
        active.flatMap((insight) =>
          insight.entries.map(({ recordId }) => recordId),
        ),
      ),
    ].filter((id) => !sampledIds.has(id));
    const hydrated =
      members.length === 0
        ? []
        : await DreamerRecordModel.findForJob(organizationId, {
            codingSessionIds: [],
            recordIds: members,
          });
    add(hydrated);
    const records = [...sampled, ...hydrated];
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const insights: Record<string, StoredInsight> = {};
    for (const insight of active) {
      insights[insight.id] = {
        what: insight.what,
        kind: insight.kind,
        description: insight.description,
        // A quote of an entry the run did not read is left out.
        quotes: insight.quotes.flatMap((quote) => {
          const id = byRef.get(linkKey(quote));
          const entry = id === undefined ? undefined : byId.get(id);
          return entry
            ? [{ entry: entry.id, piece: entry.session, text: quote.text }]
            : [];
        }),
        entries: insight.entries.flatMap(
          (ref) => byRef.get(linkKey(ref)) ?? [],
        ),
      };
    }
    const thresholds = await coreThresholds(organizationId);
    const lanes: Record<string, LaneProgress> = {};
    for (const lane of plan.lanes) {
      const repoOf = (entry: CoreEntry) => entry.canonical_repo ?? null;
      const laneRepo = typeof lane.repo === "object" ? lane.repo.repo : null;
      const queued = new Set(lane.calls.flat());
      const own = new Set(lane.insights.flatMap((id) => insights[id].entries));
      const earlier = entries.filter(
        (entry) =>
          !queued.has(entry.id) &&
          (own.has(entry.id) ||
            (!grouped.has(linkKey(refs[entry.id])) &&
              fromSample.has(entry.id) &&
              repoOf(entry) === laneRepo)),
      );
      lanes[lane.id] = {
        state: grouperStart(
          JSON.stringify({
            lane: lane.id,
            insights: lane.insights.map((id) => ({ id, ...insights[id] })),
            earlier,
            calls: lane.calls.map((call) =>
              call.flatMap((id) => byId.get(id) ?? []),
            ),
            thresholds,
          }),
        ),
      };
    }

    return {
      version: STATE_VERSION,
      stage: "grouper",
      now: scope.now,
      evidence: Object.fromEntries(
        records.map((record) => [record.id, evidenceVersionOf(record)]),
      ),
      refs,
      entries,
      sampled: [...fromSample],
      totalSessions: sampled.length,
      people: [...new Set(sampled.map((record) => record.userId))],
      insights,
      plan,
      lanes,
    };
  }

  /**
   * The Grouper's lanes, up to GROUPER_CONCURRENCY at a time, each one call
   * after the other; then their reconciliation, which the Curator starts from.
   */
  private async group(params: {
    scope: RunScope;
    state: GrouperStage;
    checkpoint: (state: JobState) => Promise<void>;
    signal: AbortSignal;
  }): Promise<CuratorStage> {
    const { scope, state, checkpoint } = params;
    const calls = new Calls({
      scope,
      stage: "grouper",
      ask: await resolveModel(scope.organizationId, "grouper"),
    });
    const save = serialized(() => checkpoint(state));
    const stop = new AbortController();
    const signal = AbortSignal.any([params.signal, stop.signal]);
    await inParallel({
      items: Object.keys(state.lanes).sort(),
      limit: GROUPER_CONCURRENCY,
      onError: () => stop.abort(),
      fn: async (laneId) => {
        for (;;) {
          const lane = state.lanes[laneId];
          if ("output" in lane) return;
          const call = JSON.parse(grouperNextCall(lane.state)) as Call | null;
          if (!call) {
            state.lanes[laneId] = {
              output: JSON.parse(grouperFinish(lane.state)),
            };
          } else {
            const answered = await calls.answer({
              call,
              signal,
              apply: (answer) => grouperApply(lane.state, call.id, answer),
            });
            state.lanes[laneId] = { state: answered };
          }
          await save();
        }
      },
    });

    const grouped = JSON.parse(
      lanesReconcile(
        JSON.stringify(state.plan),
        JSON.stringify(
          Object.values(state.lanes).flatMap((lane) =>
            "output" in lane ? [lane.output] : [],
          ),
        ),
        JSON.stringify(await coreThresholds(scope.organizationId)),
      ),
    ) as CoreGroupedInsight[];

    // Every active insight goes to the Curator: as the lanes left it, or as
    // it was when no lane changed it. Archived ones stay as they are.
    const archived = new Set(state.plan.archived);
    const insights = new Map<string, RunInsight>();
    for (const [id, insight] of Object.entries(state.insights)) {
      if (archived.has(id)) continue;
      insights.set(id, {
        id,
        existing: true,
        ...insight,
        added: [],
        revised: false,
      });
    }
    for (const insight of grouped) {
      const existing = insight.key.kind === "existing";
      const id =
        insight.key.kind === "existing" ? insight.key.id : randomUUID();
      insights.set(id, {
        id,
        existing,
        what: insight.what,
        kind: insight.kind,
        description: insight.description,
        quotes: insight.quotes,
        entries: insight.entries,
        added: insight.added,
        revised: insight.revised,
      });
    }
    const next: CuratorStage = {
      version: state.version,
      stage: "curator",
      now: state.now,
      evidence: state.evidence,
      refs: state.refs,
      entries: state.entries,
      sampled: state.sampled,
      totalSessions: state.totalSessions,
      people: state.people,
      ...(state.notices ? { notices: state.notices } : {}),
      insights: [...insights.values()],
    };
    await checkpoint(next);
    return next;
  }

  /** Store the output and mark the run done. */
  private async save(params: {
    scope: RunScope;
    state: CuratorStage;
    notice: string | null;
  }): Promise<void> {
    const { scope, state, notice } = params;
    const refsOf = (ids: string[]) =>
      [...new Set(ids)].flatMap((id) => {
        const ref = state.refs[id];
        return ref ? [{ recordId: ref.recordId, entryId: ref.entryId }] : [];
      });
    const { lessons, proposals } = curatorPublication(state);

    const lastDone = await DreamerRunModel.findLastDoneState(
      scope.organizationId,
    );
    await DreamerRunModel.saveOutput({
      lease: leaseOf(scope),
      organizationId: scope.organizationId,
      evidence: state.evidence,
      // An earlier insight gets only the entries this run added to it.
      insights: state.insights.map((insight) => ({
        key: insight.id,
        id: insight.id,
        existing: insight.existing,
        what: insight.what,
        kind: insight.kind,
        description: insight.description,
        quotes: quotesOf(state, insight.quotes),
        revised: insight.revised,
        entries: refsOf(insight.existing ? insight.added : insight.entries),
      })),
      lessons,
      proposals,
      notice,
      // An entry whose record changed or went before it was published was
      // not gone through: a later run reads it again.
      state: (standing) =>
        ({
          version: STATE_VERSION,
          stage: "done",
          seen: [
            ...new Set([
              ...seenOf(lastDone).keys,
              ...state.sampled.flatMap((id) => {
                const ref = state.refs[id];
                return standing.has(ref.recordId) ? [seenKey(ref)] : [];
              }),
            ]),
          ],
        }) satisfies DoneState,
    });
  }
}

/**
 * The `dreamer_run_v2` task: run, or resume, one run. The run reports its
 * own failure; a shutdown hands the task back, and the next attempt resumes
 * the run from the state it saved.
 */
export async function handleDreamerRun(
  payload: Record<string, unknown>,
  context: TaskHandlerContext,
): Promise<void> {
  if (typeof payload.runId !== "string") throw new Error("Missing runId");
  try {
    await dreamerJob.run({
      runId: payload.runId,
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

/**
 * The `dreamer_run` task an older version queued: the run goes on as a
 * `dreamer_run_v2` task.
 */
export async function handleLegacyDreamerRun(
  payload: Record<string, unknown>,
): Promise<void> {
  if (typeof payload.runId !== "string") throw new Error("Missing runId");
  await enqueueDreamerRun(payload.runId);
}

// === internal ===

const dreamerJob = new DreamerJob();

/**
 * 1: the Grouper of one call list (`grouper`, `insightIds`); 2: lanes;
 * 3: evidence versions cover each entry's prompts; 4: insights have a kind,
 * a description and quotes, and the Curator's input is an index of its
 * evidence files. A run stopped mid-stage by an earlier version starts over
 * from its records, not from its state.
 */
const STATE_VERSION = 4;
/** Starts over after a retraction scrubbed the run, before it gives up. */
const MAX_RESTARTS = 3;
/** How often an ended run's task tries again to delete orphaned batches. */
const ORPHAN_SWEEP_MS = 60 * 60_000;
/** Lanes of the Grouper that call the model at once. */
const GROUPER_CONCURRENCY = 4;
/** Sessions the Miner goes through at once. */
const MINER_CONCURRENCY = 4;
/** One call; the prototype allowed 900 s for one `claude -p`. */
const CALL_TIMEOUT_MS = 15 * 60_000;
/**
 * Characters per token of the Grouper's listing of an insight, and the
 * characters of its line beside `what`: `- G<k> (<n> entries, <m> sessions): `.
 */
const CHARS_PER_TOKEN = 4;
const LISTING_CHARS = 40;
const NO_JSON = "ARCHESTRA_DREAMER_NO_JSON";
const NO_MODEL =
  "Dreamer needs the organization's default LLM API key and default model. Set them in the LLM settings and start the run again.";
const NO_EMBEDDINGS =
  "Dreamer has too many insights to group without embeddings. Choose an embedding model in the knowledge base settings and start the run again.";

/** Who runs the run, under which claim, and its day. */
type RunScope = {
  runId: string;
  claim: string;
  /**
   * The claim of the run's task: the run's every checkpoint, publication and
   * failure is written only while it holds the task (`DreamerRunModel`).
   */
  task?: TaskClaim;
  organizationId: string;
  /** The UTC day the run started, `YYYY-MM-DD`. */
  now: string;
};

type EntryRef = { recordId: string; entryId: string; contentHash: string };
type Call = { id: string; prompt: DreamerPrompt };
type Ask = (params: {
  prompt: DreamerPrompt;
  signal: AbortSignal;
}) => Promise<{ text: string; usage: TokenUsage }>;
type TokenUsage = { inputTokens: number; outputTokens: number };

/** The core's `Entry`. */
type CoreEntry = {
  id: string;
  kind: "task" | "problem";
  session: string;
  day: string;
  repo: string;
  canonical_repo?: string;
  project: string;
  person: string;
  text: string;
  quote: string;
  needed: string;
  skill: string;
  content_hash?: string;
  /** The prompts it comes from; the host's, the core never reads it. */
  prompt_hashes?: DreamerPromptHash[];
};

/** The core's `LanePlan`. */
type CoreLanePlan = {
  lanes: Array<{
    id: string;
    repo: { repo: string } | "cross_repo";
    insights: string[];
    calls: string[][];
  }>;
  archived: string[];
};

/** The core's `GroupedInsight`. */
type CoreGroupedInsight = {
  key:
    | { kind: "existing"; id: string }
    | { kind: "new"; lane: string; n: number };
  what: string;
  kind: DreamerInsightKind | null;
  description: string;
  quotes: CoreInsightQuote[];
  entries: string[];
  added: string[];
  revised: boolean;
};

/** An active insight of an earlier run, by the run's entry ids. */
type StoredInsight = Omit<CuratorInsight, "id">;

/** An insight the Curator reads. */
type RunInsight = CuratorInsight & {
  existing: boolean;
  /** Entries this run put in it: all an earlier insight gets stored. */
  added: string[];
  /** This run rewrote its description and quotes. */
  revised: boolean;
};

/** One lane of the Grouper: its core state, then its output. */
type LaneProgress = { state: string } | { output: unknown };

/** What a run keeps between its calls, in `dreamer_runs.state`. */
type JobBase = {
  version: typeof STATE_VERSION;
  now: string;
  /** The evidence version of each record the run read. */
  evidence: Record<string, DreamerEvidenceVersion>;
  /** The core's entry ids, each with the record entry it is. */
  refs: Record<string, EntryRef>;
  entries: CoreEntry[];
  /** The entries of the records of the run's sessions: what it goes through. */
  sampled: string[];
  /** The records of the run's sessions. */
  totalSessions: number;
  /** Whose sessions the run took. */
  people: string[];
  /** What the run's stages could not do, for the finished run to show. */
  notices?: string[];
};
type GrouperStage = JobBase & {
  stage: "grouper";
  insights: Record<string, StoredInsight>;
  plan: CoreLanePlan;
  lanes: Record<string, LaneProgress>;
};
type CuratorStage = JobBase & {
  stage: "curator";
  insights: RunInsight[];
  /** The Curator's progress, from its first checkpoint on. */
  curator?: CuratorProgress;
};
type JobState = GrouperStage | CuratorStage;
/**
 * A finished run keeps which record entries runs went through so far:
 * `recordId:entryId:contentHash`; one of a run of version 1 has no hash.
 */
type DoneState = {
  version: 1 | 2 | 3 | typeof STATE_VERSION;
  stage: "done";
  seen: string[];
};

/**
 * The Grouper needs embeddings (a repository's insights exceed the prompt
 * budget), and the organization has no embedding model, or the insights
 * would not embed. Its message says what to set.
 */
class DreamerEmbeddingsRequiredError extends DreamerRunError {
  override name = "DreamerEmbeddingsRequiredError";
}

/** The worker's hold on the run, as every fenced write takes it. */
function leaseOf(scope: RunScope): DreamerRunLease {
  return { id: scope.runId, claim: scope.claim, task: scope.task };
}

/**
 * Fail the run only while no worker holds it: one another worker took stays
 * its own. False when the task went to another worker meanwhile.
 */
async function failUnheld(
  runId: string,
  task: TaskClaim | undefined,
): Promise<boolean> {
  try {
    await DreamerRunModel.markFailed({
      id: runId,
      error: "The run kept losing the evidence it read",
      claim: null,
      task,
    });
    return true;
  } catch (error) {
    if (error instanceof DreamerLostClaim) return false;
    throw error;
  }
}

/** The model calls of one step, and what to do with an answer with no JSON. */
class Calls {
  constructor(
    private readonly params: {
      scope: RunScope;
      stage: DreamerRunStage;
      ask: Ask;
    },
  ) {}

  /**
   * Ask the call and apply the answer. An answer with no JSON object is
   * asked once more; a second one fails the run.
   */
  async answer<T>(params: {
    call: Call;
    signal: AbortSignal;
    apply: (answer: string) => T;
  }): Promise<T> {
    const { call, signal, apply } = params;
    const { scope, stage, ask } = this.params;
    const lease = leaseOf(scope);
    for (let attempt = 1; ; attempt++) {
      const started = Date.now();
      let answer: string;
      // A worker that lost the run pays for no more calls.
      await DreamerRunModel.admit(lease);
      try {
        const turn = await ask({ prompt: call.prompt, signal });
        answer = turn.text;
        await DreamerRunModel.addTokens({ ...lease, stage, usage: turn.usage });
      } catch (error) {
        if (signal.aborted || error instanceof DreamerLostClaim) throw error;
        throw new DreamerRunError(
          `The model call ${call.id} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      logger.debug(
        {
          runId: scope.runId,
          callId: call.id,
          promptChars: call.prompt.system.length + call.prompt.user.length,
          answerChars: answer.length,
          ms: Date.now() - started,
        },
        "Dreamer model call",
      );
      let applied: T;
      try {
        applied = apply(answer);
      } catch (error) {
        const code = codeOf(error);
        if (code === NO_JSON && attempt === 1) {
          logger.info(
            { runId: scope.runId, callId: call.id },
            "Dreamer: the answer held no JSON object; asking again",
          );
          continue;
        }
        throw new DreamerRunError(
          code === NO_JSON
            ? `The model answered ${call.id} twice with no JSON object`
            : `The dreamer core could not apply the answer to ${call.id} (${code ?? "unknown error"})`,
        );
      }
      await DreamerRunModel.addCall(lease);
      return applied;
    }
  }
}

/** `fn`, with the Miner's missing model reported as the run's failure. */
async function minerModel<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof MinerModelError) {
      throw new DreamerRunError(error.message);
    }
    throw error;
  }
}

/**
 * The core's lane plan. Insights are planned without vectors first; only
 * when a repository's insights exceed the prompt budget are they embedded,
 * and planned again. Without an embedding model that fails the run.
 */
async function planLanes(params: {
  scope: RunScope;
  unseen: CoreEntry[];
  insights: Array<{
    id: string;
    what: string;
    description: string;
    canonical_repo: string | null;
    newest_day: string;
  }>;
}): Promise<CoreLanePlan> {
  const { scope, unseen, insights } = params;
  const plan = (vectors: Map<string, number[] | null>) =>
    JSON.parse(
      lanesPlan(
        JSON.stringify({
          entries: unseen.map((entry) => ({
            key: entry.id,
            day: entry.day,
            canonical_repo: entry.canonical_repo ?? null,
          })),
          insights: insights.map((insight) => ({
            id: insight.id,
            canonical_repo: insight.canonical_repo,
            newest_day: insight.newest_day,
            // The Grouper's listing shows the description under `what`.
            tokens: Math.ceil(
              (insight.what.length +
                insight.description.length +
                LISTING_CHARS) /
                CHARS_PER_TOKEN,
            ),
            vector: vectors.get(insight.id) ?? null,
          })),
          now: scope.now,
        }),
      ),
    ) as LanesOutcome;
  const first = plan(new Map());
  if ("plan" in first) return first.plan;
  // Only the insights of a repository over the budget are embedded.
  const needed = new Set(first.embeddings_required);
  const embedded = insights.filter((insight) => needed.has(insight.id));
  let vectors: Array<number[] | null>;
  await DreamerRunModel.admit(leaseOf(scope));
  try {
    vectors = await embedBatchRaw(
      scope.organizationId,
      embedded.map((insight) => insight.what),
      { source: "dreamer:embed" },
    );
  } catch (error) {
    if (error instanceof EmbeddingModelNotConfigured) {
      throw new DreamerEmbeddingsRequiredError(NO_EMBEDDINGS);
    }
    throw error;
  }
  const second = plan(
    new Map(embedded.map((insight, k) => [insight.id, vectors[k] ?? null])),
  );
  if ("plan" in second) return second.plan;
  throw new DreamerEmbeddingsRequiredError(NO_EMBEDDINGS);
}

type LanesOutcome = { plan: CoreLanePlan } | { embeddings_required: string[] };

/**
 * A model call with the LLM key and the model of the step (`grouper`, whose
 * own model falls back to the run's) of the dreamer settings, else the
 * organization's defaults.
 */
async function resolveModel(
  organizationId: string,
  step: "grouper",
): Promise<Ask> {
  const chat = await resolveChat(organizationId, step);
  // No temperature: the prototype ran `claude -p` with the model's default.
  return async ({ prompt, signal }) => {
    const turn = await dreamerChatTurn({
      ...chat,
      system: prompt.system,
      messages: [{ role: "user", content: prompt.user }],
      promptCache: "system",
      abortSignal: AbortSignal.any([
        signal,
        AbortSignal.timeout(CALL_TIMEOUT_MS),
      ]),
    });
    return { text: turn.content, usage: turn.usage };
  };
}

/** The model of the step (`run` for the Curator) and how to call it. */
async function resolveChat(
  organizationId: string,
  step: "run" | "grouper",
): Promise<CuratorChatParams> {
  const chosen = await resolveDreamerModel(organizationId, step);
  if (!chosen) throw new DreamerRunError(NO_MODEL);
  const { keyId, model } = chosen;
  const resolved = await resolveApiKeyFromChatApiKey(keyId);
  if (!resolved) throw new DreamerRunError(NO_MODEL);
  let llm: ReturnType<typeof createDirectLLMModel>;
  try {
    llm = createDirectLLMModel({
      provider: resolved.provider,
      apiKey: resolved.apiKey ?? undefined,
      modelName: model.modelId,
      baseUrl: resolved.baseUrl,
      chatApiKeyId: keyId,
      vertexAiSettings: resolved.vertexAiSettings,
    });
  } catch (error) {
    throw new DreamerRunError(
      error instanceof Error ? error.message : NO_MODEL,
    );
  }
  const maxOutputTokens = defaultMaxOutputTokens(
    resolved.provider,
    await resolveModelOutputBudget({
      provider: resolved.provider,
      modelName: model.modelId,
      chatApiKeyId: keyId,
    }),
  );
  return {
    source: "dreamer:run",
    provider: resolved.provider,
    model: llm,
    modelName: model.modelId,
    baseUrl: resolved.baseUrl,
    maxOutputTokens,
  };
}

/**
 * Run `fn` on the items, at most `limit` at a time. The first error starts
 * no more items, calls `onError`, and is thrown once the running ones end.
 */
async function inParallel<T>(params: {
  items: T[];
  limit: number;
  fn: (item: T) => Promise<void>;
  onError: () => void;
}): Promise<void> {
  const { items, limit, fn, onError } = params;
  let next = 0;
  let first: { error: unknown } | null = null;
  const worker = async () => {
    while (!first && next < items.length) {
      const item = items[next++];
      try {
        await fn(item);
      } catch (error) {
        if (!first) {
          first = { error };
          onError();
        }
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  if (first) throw (first as { error: unknown }).error;
}

/** The quotes as the run stores them: by their record entries. */
function quotesOf(
  state: Pick<JobBase, "refs">,
  quotes: CoreInsightQuote[],
): DreamerInsightQuote[] {
  return quotes.flatMap((quote) => {
    const ref = state.refs[quote.entry];
    return ref
      ? [{ recordId: ref.recordId, entryId: ref.entryId, text: quote.text }]
      : [];
  });
}

/** A link's key: a record entry as insights and lessons name it. */
function linkKey(ref: { recordId: string; entryId: string }): string {
  return `${ref.recordId}:${ref.entryId}`;
}

function seenKey(ref: EntryRef): string {
  return `${ref.recordId}:${ref.entryId}:${ref.contentHash}`;
}

/**
 * The entries runs went through, from the last finished run's state. A key
 * of a version 1 run has no hash and matches its entry whatever it holds now.
 */
function seenOf(state: unknown): {
  keys: string[];
  has: (ref: EntryRef) => boolean;
} {
  const keys = isDoneState(state) ? state.seen : [];
  const set = new Set(keys);
  return {
    keys,
    has: (ref) => set.has(seenKey(ref)) || set.has(linkKey(ref)),
  };
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

function isJobState(state: unknown): state is JobState {
  const s = state as Partial<JobState> | null;
  return (
    s?.version === STATE_VERSION &&
    (s.stage === "grouper" || s.stage === "curator")
  );
}

/** A state an earlier version of the job saved mid-run. */
function isLegacyState(state: unknown): boolean {
  const s = state as { version?: unknown; stage?: unknown } | null;
  return (
    (s?.version === 1 || s?.version === 2 || s?.version === 3) &&
    (s.stage === "grouper" || s.stage === "curator")
  );
}

function isDoneState(state: unknown): state is DoneState {
  const s = state as Partial<DoneState> | null;
  return (
    (s?.version === 1 ||
      s?.version === 2 ||
      s?.version === 3 ||
      s?.version === STATE_VERSION) &&
    s.stage === "done" &&
    Array.isArray(s.seen)
  );
}
