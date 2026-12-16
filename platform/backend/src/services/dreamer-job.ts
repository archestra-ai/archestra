import { randomUUID } from "node:crypto";
import {
  corpusEvaluate,
  curatorApply,
  curatorFinish,
  curatorNextCalls,
  curatorStart,
  grouperApply,
  grouperFinish,
  grouperNextCall,
  grouperStart,
  lanesPlan,
  lanesReconcile,
  recordEntries,
  systemPrompt,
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
import DreamerSetupModel from "@/models/dreamer-setup";
import { enqueueDreamerRun } from "@/services/dreamer";
import { canonicalRepoOf } from "@/services/dreamer-canonical-repo";
import { dreamerChatTurn } from "@/services/dreamer-llm";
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
import type { TaskHandlerContext } from "@/types";
import {
  type DreamerAgentSetup,
  DreamerChangeKindSchema,
  type DreamerRunStage,
  type DreamerScope,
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
 * 2. The Curator finds the lessons of the insights and writes a proposal for
 *    each change, up to four calls at a time.
 * 3. Insights, lessons and proposals are stored in one transaction, each
 *    proposal with its support measured against every eligible piece of the
 *    window, not only the run's sessions.
 *
 * The run is the worker's while it holds its claim: every write of the job
 * checks it, and a worker that lost it stops without a word. The core's
 * state is saved on the run after every answer, so a run whose worker
 * stopped resumes where it was. Prompts and answers are never logged: they
 * hold what people did in their sessions.
 */
class DreamerJob {
  /**
   * Run, or resume, the run. A run that fails is marked failed with a plain
   * error. When `signal` aborts (the worker shuts down), the run stays as it
   * is and the error is thrown, so the task is queued again.
   */
  async run(params: { runId: string; signal?: AbortSignal }): Promise<void> {
    const signal = params.signal ?? new AbortController().signal;
    for (let restarts = 0; ; restarts++) {
      const run = await DreamerRunModel.findForJob(params.runId);
      if (!run || run.status === "done" || run.status === "failed") return;
      // After a lost claim, only a scrubbed run is taken again: one another
      // worker holds is left to it.
      const claimed = await DreamerRunModel.claim(run.id, {
        scrubbed: restarts > 0,
      });
      if (!claimed) return;
      const { claim } = claimed;
      const scope: RunScope = {
        runId: run.id,
        claim,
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
        logger.info({ runId: run.id }, "Dreamer run done");
        return;
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof RunScrubbedError) {
          if (restarts < MAX_RESTARTS) {
            logger.info(
              { runId: run.id },
              "Dreamer run: it was scrubbed or taken over; starting again if it is free",
            );
            continue;
          }
          // Only a run nobody holds: one another worker took stays its own.
          await DreamerRunModel.markFailed({
            id: run.id,
            error: "The run kept losing the evidence it read",
            claim: null,
          });
          return;
        }
        const message =
          error instanceof DreamerRunError
            ? error.message
            : "The run failed unexpectedly";
        // The message of an unexpected error may quote session data.
        logger.warn(
          {
            runId: run.id,
            error: message,
            errorName: error instanceof Error ? error.name : typeof error,
          },
          "Dreamer run failed",
        );
        await DreamerRunModel.markFailed({ id: run.id, error: message, claim });
        return;
      }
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
    const checkpoint = async (state: JobState) => {
      const saved = await DreamerRunModel.saveState({
        id: scope.runId,
        claim: scope.claim,
        state,
      });
      if (!saved) throw new RunScrubbedError();
    };
    let state: JobState | null = isJobState(params.saved) ? params.saved : null;
    if (!state) {
      // A run saved by the job before lanes restarts its Grouper: its
      // sessions were mined already.
      const legacy = isLegacyState(params.saved);
      // Evidence retracted since the last run (also by an older worker)
      // leaves before anything is read or mined.
      await dreamerEvidence.reconcile(scope.organizationId);
      const sessions = await CodingSessionModel.findForRun(
        scope.organizationId,
        params.sessionsLimit,
      );
      const codingSessionIds = sessions.map(({ id }) => id);
      if (!legacy) await this.mine({ scope, codingSessionIds, signal });
      state = await this.prepare({ scope, codingSessionIds });
      await checkpoint(state);
    }
    const curating =
      state.stage === "grouper"
        ? await this.group({ scope, state, checkpoint, signal })
        : state;
    await runCuratorStage({ scope, state: curating, checkpoint, signal });
    await this.save({ scope, state: curating });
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
    signal: AbortSignal;
  }): Promise<void> {
    const { scope } = params;
    const held = { id: scope.runId, claim: scope.claim };
    await DreamerRunModel.startMining({
      ...held,
      sessions: params.codingSessionIds.length,
    });
    if (params.codingSessionIds.length === 0) return;
    let resolved: MinerAsk;
    try {
      resolved = await resolveMiner(scope.organizationId);
    } catch (error) {
      if (error instanceof MinerModelError) {
        throw new DreamerRunError(error.message);
      }
      throw error;
    }
    const ask: MinerAsk = async (call) => {
      const answer = await resolved(call);
      await DreamerRunModel.addTokens({
        ...held,
        stage: "miner",
        usage: answer.usage,
      });
      return answer;
    };
    const queue = [...params.codingSessionIds];
    const worker = async () => {
      for (
        let codingSessionId = queue.shift();
        codingSessionId !== undefined;
        codingSessionId = queue.shift()
      ) {
        let outcome: "succeeded" | "skipped" | "failed";
        try {
          outcome = await mineSession({
            codingSessionId,
            ask,
            signal: params.signal,
          });
        } catch (error) {
          if (params.signal.aborted) throw error;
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
        // A worker that lost the run pays for no more reviews.
        if (!(await DreamerRunModel.addMined({ ...held, outcome }))) {
          queue.length = 0;
          throw new RunScrubbedError();
        }
      }
    };
    await Promise.all(Array.from({ length: MINER_CONCURRENCY }, worker));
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
    const members = [
      ...new Set(
        stored.flatMap((insight) =>
          insight.entries.map(({ recordId }) => recordId),
        ),
      ),
    ].filter((id) => !sampledIds.has(id));
    const records = [
      ...sampled,
      ...(members.length === 0
        ? []
        : await DreamerRecordModel.findForJob(organizationId, {
            codingSessionIds: [],
            recordIds: members,
          })),
    ];

    const refs: Record<string, EntryRef> = {};
    const byRef = new Map<string, string>();
    const entries: CoreEntry[] = [];
    const fromSample = new Set<string>();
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
        entries.push({ ...entry, id });
        if (sampledIds.has(record.id)) fromSample.add(id);
      });
    }
    const byId = new Map(entries.map((entry) => [entry.id, entry]));

    // Insights with no entry left are not grouped into: they go with the
    // run's publication.
    const insights: Record<string, StoredInsight> = {};
    for (const insight of stored) {
      const ids = insight.entries.flatMap(
        (ref) => byRef.get(linkKey(ref)) ?? [],
      );
      if (ids.length > 0)
        insights[insight.id] = { what: insight.what, entries: ids };
    }
    const grouped = new Set(
      Object.values(insights).flatMap((insight) => insight.entries),
    );
    const seen = seenOf(
      await DreamerRunModel.findLastDoneState(organizationId),
    );
    const unseen = entries.filter(
      (entry) =>
        fromSample.has(entry.id) &&
        !grouped.has(entry.id) &&
        !seen.has(refs[entry.id]),
    );

    const plan = await planLanes({
      scope,
      unseen,
      insights: Object.entries(insights).map(([id, insight]) => {
        const of = insight.entries.flatMap((x) => byId.get(x) ?? []);
        const repos = new Set(of.map((entry) => entry.canonical_repo ?? null));
        return {
          id,
          what: insight.what,
          canonical_repo: repos.size === 1 ? [...repos][0] : null,
          newest_day:
            of
              .map((entry) => entry.day)
              .sort()
              .at(-1) ?? scope.now,
        };
      }),
    });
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
            (!grouped.has(entry.id) &&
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
   * after the other; then their reconciliation and the Curator's start.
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
        what: insight.what,
        entries: insight.entries,
        added: [],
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
        entries: insight.entries,
        added: insight.added,
      });
    }
    const labelled = [...insights.values()].map((insight, k) => ({
      ...insight,
      label: `I${String(k + 1).padStart(3, "0")}`,
    }));
    const setups = await DreamerSetupModel.findForUsers({
      organizationId: scope.organizationId,
      userIds: state.people,
    });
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
      insights: labelled,
      curator: curatorStart(
        JSON.stringify({
          insights: labelled.map(({ label, what, entries }) => ({
            id: label,
            what,
            entries,
          })),
          entries: state.entries,
          total_sessions: state.totalSessions,
          setup: toCoreSetup(setups.map(({ setup }) => setup)),
          thresholds: await coreThresholds(scope.organizationId),
        }),
      ),
    };
    await checkpoint(next);
    return next;
  }

  /** Store the output and mark the run done. */
  private async save(params: {
    scope: RunScope;
    state: CuratorStage;
  }): Promise<void> {
    const { scope, state } = params;
    const output = JSON.parse(curatorFinish(state.curator)) as CuratorOutput;
    const byId = new Map(state.entries.map((entry) => [entry.id, entry]));
    const refsOf = (ids: string[]) =>
      [...new Set(ids)].flatMap((id) => {
        const ref = state.refs[id];
        return ref ? [{ recordId: ref.recordId, entryId: ref.entryId }] : [];
      });
    const peopleOf = (ids: string[]) =>
      new Set(ids.flatMap((id) => byId.get(id)?.person ?? []));

    const lessons: Parameters<typeof DreamerRunModel.saveOutput>[0]["lessons"] =
      [];
    const addLesson = (lesson: CoreLesson, scope: DreamerScope) => {
      if (lessons.some((saved) => saved.key === lesson.id)) return;
      const none = lesson.change === "none";
      lessons.push({
        key: lesson.id,
        text: lesson.lesson,
        changeKind: lesson.change,
        skill: lesson.skill || null,
        scope,
        whyNone: none ? lesson.why : null,
        insightKeys: lesson.insights,
        entries: refsOf(lesson.cases),
      });
    };
    const kept = output.proposals.flatMap((proposal) => {
      const changeKind = DreamerChangeKindSchema.safeParse(proposal.change);
      return changeKind.success
        ? [{ proposal, changeKind: changeKind.data }]
        : [];
    });
    const support = await supportOf({
      scope,
      proposals: kept.map(({ proposal }) => {
        const cited = proposal.cases.flatMap((id) => byId.get(id) ?? []);
        return { scope: proposal.to.scope, cited };
      }),
    });
    const proposals = kept.map(({ proposal, changeKind }, k) => {
      for (const lesson of proposal.lessons) {
        addLesson(lesson, proposal.to.scope);
      }
      const repos = new Set(
        proposal.cases.flatMap((id) => byId.get(id)?.repo || []),
      );
      // The lessons are rows of their own.
      const body: Record<string, unknown> = { ...proposal };
      delete body.lessons;
      return {
        changeKind,
        scope: proposal.to.scope,
        repo: repos.size === 1 ? [...repos][0] : null,
        target: targetOf(proposal),
        body,
        sessionsN: support[k].supporting,
        sessionsM: support[k].eligible,
        lessonKeys: proposal.lessons.map((lesson) => lesson.id),
      };
    });
    const { team_people: teamPeople } = await coreThresholds(
      scope.organizationId,
    );
    for (const lesson of output.no_change) {
      addLesson(
        lesson,
        peopleOf(lesson.cases).size >= teamPeople ? "team" : "personal",
      );
    }

    const lastDone = await DreamerRunModel.findLastDoneState(
      scope.organizationId,
    );
    const saved = await DreamerRunModel.saveOutput({
      runId: scope.runId,
      claim: scope.claim,
      organizationId: scope.organizationId,
      evidence: state.evidence,
      // An earlier insight gets only the entries this run added to it.
      insights: state.insights.map((insight) => ({
        key: insight.label,
        id: insight.id,
        existing: insight.existing,
        what: insight.what,
        entries: refsOf(insight.existing ? insight.added : insight.entries),
      })),
      lessons,
      proposals,
      state: {
        version: STATE_VERSION,
        stage: "done",
        seen: [
          ...new Set([
            ...seenOf(lastDone).keys,
            ...state.sampled.map((id) => seenKey(state.refs[id])),
          ]),
        ],
      } satisfies DoneState,
    });
    if (!saved) throw new RunScrubbedError();
  }
}

/**
 * The Curator's calls, up to CURATOR_CONCURRENCY at a time, on the insights
 * the Grouper left: the pure Curator of the core, which writes each change
 * as a proposal.
 */
async function runCuratorStage(params: {
  scope: RunScope;
  state: CuratorStage;
  checkpoint: (state: JobState) => Promise<void>;
  signal: AbortSignal;
}): Promise<void> {
  const { scope, state, checkpoint } = params;
  if ((JSON.parse(curatorNextCalls(state.curator)) as Call[]).length === 0) {
    return;
  }
  const calls = new Calls({
    scope,
    stage: "curator",
    ask: await resolveModel(scope.organizationId, "run"),
  });
  const save = serialized(() => checkpoint(state));
  for (;;) {
    const waiting = JSON.parse(curatorNextCalls(state.curator)) as Call[];
    if (waiting.length === 0) break;
    // A failed call stops the others: the run fails anyway.
    const stop = new AbortController();
    const signal = AbortSignal.any([params.signal, stop.signal]);
    await inParallel({
      items: waiting,
      limit: CURATOR_CONCURRENCY,
      onError: () => stop.abort(),
      fn: async (call) => {
        // Applied to the state as it is when the answer comes, so answers
        // that come at once all stay.
        await calls.answer({
          call,
          signal,
          apply: (answer) => {
            state.curator = curatorApply(state.curator, call.id, answer);
          },
        });
        await save();
      },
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

/** 1: the Grouper of one call list (`grouper`, `insightIds`); 2: lanes. */
const STATE_VERSION = 2;
/** Starts over after a retraction scrubbed the run, before it gives up. */
const MAX_RESTARTS = 3;
const CURATOR_CONCURRENCY = 4;
/** Lanes of the Grouper that call the model at once. */
const GROUPER_CONCURRENCY = 4;
/** Sessions the Miner goes through at once. */
const MINER_CONCURRENCY = 4;
/** One call; the prototype allowed 900 s for one `claude -p`. */
const CALL_TIMEOUT_MS = 15 * 60_000;
/** The days of the window that support is measured in. */
const WINDOW_DAYS = 90;
/**
 * Characters per token of the Grouper's listing of an insight, and the
 * characters of its line beside `what`: `- G<k> (<n> entries, <m> sessions): `.
 */
const CHARS_PER_TOKEN = 4;
const LISTING_CHARS = 40;
const NO_JSON = "ARCHESTRA_DREAMER_NO_JSON";
const EMBEDDINGS_REQUIRED = "ARCHESTRA_DREAMER_EMBEDDINGS_REQUIRED";
const NO_MODEL =
  "Dreamer needs the organization's default LLM API key and default model. Set them in the LLM settings and start the run again.";
const NO_EMBEDDINGS =
  "Dreamer has too many insights to group without embeddings. Choose an embedding model in the knowledge base settings and start the run again.";

/** Who runs the run, under which claim, and its day. */
type RunScope = {
  runId: string;
  claim: string;
  organizationId: string;
  /** The UTC day the run started, `YYYY-MM-DD`. */
  now: string;
};

type EntryRef = { recordId: string; entryId: string; contentHash: string };
type Call = { id: string; prompt: string };
type Ask = (params: {
  prompt: string;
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
  entries: string[];
  added: string[];
};

/** The core's `Lesson`. */
type CoreLesson = {
  id: string;
  insights: string[];
  lesson: string;
  change: "rule" | "skill_edit" | "new_skill" | "setup" | "none";
  cases: string[];
  skill: string;
  why: string;
};

/** The core's `Proposal`, with the fields the job reads. */
type CoreProposal = Record<string, unknown> & {
  change: CoreLesson["change"];
  skill: string;
  lessons: CoreLesson[];
  cases: string[];
  new_skill: { name: string } | null;
  to: { scope: DreamerScope; path: string; note: string };
  count: { sessions: number };
};

type CuratorOutput = { proposals: CoreProposal[]; no_change: CoreLesson[] };

/** An active insight of an earlier run, by the run's entry ids. */
type StoredInsight = { what: string; entries: string[] };

/** An insight the Curator reads, under its label `I<k>` in the prompts. */
type RunInsight = {
  id: string;
  existing: boolean;
  what: string;
  entries: string[];
  /** Entries this run put in it: all an earlier insight gets stored. */
  added: string[];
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
};
type GrouperStage = JobBase & {
  stage: "grouper";
  insights: Record<string, StoredInsight>;
  plan: CoreLanePlan;
  lanes: Record<string, LaneProgress>;
};
type CuratorStage = JobBase & {
  stage: "curator";
  insights: Array<RunInsight & { label: string }>;
  curator: string;
};
type JobState = GrouperStage | CuratorStage;
/**
 * A finished run keeps which record entries runs went through so far:
 * `recordId:entryId:contentHash`; one of a run of version 1 has no hash.
 */
type DoneState = {
  version: 1 | typeof STATE_VERSION;
  stage: "done";
  seen: string[];
};

/** A failure the run reports as it is: plain, with no session data in it. */
class DreamerRunError extends Error {}

/**
 * The Grouper needs embeddings (a repository's insights exceed the prompt
 * budget), and the organization has no embedding model, or the insights
 * would not embed. Its message says what to set.
 */
class DreamerEmbeddingsRequiredError extends DreamerRunError {
  override name = "DreamerEmbeddingsRequiredError";
}

/**
 * The run's state was dropped while the worker held it (a piece it quotes
 * was retracted), or another worker took the run: the worker starts again
 * only when the run is free.
 */
class RunScrubbedError extends Error {}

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
    const held = { id: scope.runId, claim: scope.claim };
    for (let attempt = 1; ; attempt++) {
      const started = Date.now();
      let answer: string;
      try {
        const turn = await ask({ prompt: call.prompt, signal });
        answer = turn.text;
        await DreamerRunModel.addTokens({ ...held, stage, usage: turn.usage });
      } catch (error) {
        if (signal.aborted) throw error;
        throw new DreamerRunError(
          `The model call ${call.id} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      logger.debug(
        {
          runId: scope.runId,
          callId: call.id,
          promptChars: call.prompt.length,
          answerChars: answer.length,
          ms: Date.now() - started,
        },
        "Dreamer model call",
      );
      try {
        const applied = apply(answer);
        await DreamerRunModel.addCall(held);
        return applied;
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
    }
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
    canonical_repo: string | null;
    newest_day: string;
  }>;
}): Promise<CoreLanePlan> {
  const { scope, unseen, insights } = params;
  const plan = (vectors: Array<number[] | null> | null) =>
    JSON.parse(
      lanesPlan(
        JSON.stringify({
          entries: unseen.map((entry) => ({
            key: entry.id,
            day: entry.day,
            canonical_repo: entry.canonical_repo ?? null,
          })),
          insights: insights.map((insight, k) => ({
            id: insight.id,
            canonical_repo: insight.canonical_repo,
            newest_day: insight.newest_day,
            tokens: Math.ceil(
              (insight.what.length + LISTING_CHARS) / CHARS_PER_TOKEN,
            ),
            vector: vectors?.[k] ?? null,
          })),
          now: scope.now,
        }),
      ),
    ) as CoreLanePlan;
  try {
    return plan(null);
  } catch (error) {
    if (codeOf(error) !== EMBEDDINGS_REQUIRED) throw error;
  }
  let vectors: Array<number[] | null>;
  try {
    vectors = await embedBatchRaw(
      scope.organizationId,
      insights.map((insight) => insight.what),
      { source: "dreamer:embed" },
    );
  } catch (error) {
    if (error instanceof EmbeddingModelNotConfigured) {
      throw new DreamerEmbeddingsRequiredError(NO_EMBEDDINGS);
    }
    throw error;
  }
  try {
    return plan(vectors);
  } catch (error) {
    if (codeOf(error) === EMBEDDINGS_REQUIRED) {
      throw new DreamerEmbeddingsRequiredError(NO_EMBEDDINGS);
    }
    throw error;
  }
}

/**
 * `N` of `M` of each proposal: its distinct cited pieces, out of every
 * eligible piece of the window in its scope (the pieces of one repository,
 * of its one person for a personal proposal, else the whole window), whether
 * or not the run took their sessions.
 */
async function supportOf(params: {
  scope: RunScope;
  proposals: Array<{ scope: DreamerScope; cited: CoreEntry[] }>;
}): Promise<Array<{ supporting: number; eligible: number }>> {
  const { scope, proposals } = params;
  if (proposals.length === 0) return [];
  const since = new Date(`${scope.now}T00:00:00Z`);
  since.setUTCDate(since.getUTCDate() - WINDOW_DAYS);
  const pieces = await DreamerRecordModel.findCorpusWindow({
    organizationId: scope.organizationId,
    since: since.toISOString().slice(0, 10),
  });
  const keys = new Set<string>();
  const answers = JSON.parse(
    corpusEvaluate(
      JSON.stringify({
        // A piece key names one piece of one person; a second person's
        // piece of the same name is left out rather than fail the run.
        pieces: pieces
          .filter(
            (piece) => !keys.has(piece.pieceKey) && keys.add(piece.pieceKey),
          )
          .map((piece) => ({
            key: piece.pieceKey,
            owner: piece.userId,
            day: piece.day,
            canonical_repo: piece.canonicalRepo,
            skipped: piece.skipped,
            task_only: piece.taskOnly,
            // The friction is kept as its value: all of it as tool errors.
            friction: { tool_errors: piece.friction, user_interruptions: 0 },
            failures: [],
            recovered: 0,
          })),
        now: scope.now,
        window: { days: WINDOW_DAYS },
        queries: proposals.map(({ scope: audience, cited }) => ({
          scope: corpusScope(audience, cited),
          citations: [...new Set(cited.map((entry) => entry.session))],
        })),
      }),
    ),
  ) as Array<{ support: { supporting: number; eligible: number } }>;
  return answers.map(({ support }) => support);
}

/** The core's corpus `Scope` of a proposal. */
function corpusScope(audience: DreamerScope, cited: CoreEntry[]) {
  const people = new Set(cited.map((entry) => entry.person));
  if (audience === "personal" && people.size === 1) {
    return { personal: [...people][0] };
  }
  const repos = new Set(cited.map((entry) => entry.canonical_repo ?? null));
  const [repo] = [...repos];
  return repos.size === 1 && repo ? { repo } : "cross_repo";
}

/**
 * A model call with the LLM key and the model of the step (`run` for the
 * Curator, `grouper` for the Grouper, whose own model falls back to the
 * run's) of the dreamer settings, else the organization's defaults.
 */
async function resolveModel(
  organizationId: string,
  step: "run" | "grouper",
): Promise<Ask> {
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
  const system = systemPrompt();
  // No temperature: the prototype ran `claude -p` with the model's default.
  return async ({ prompt, signal }) => {
    const turn = await dreamerChatTurn({
      source: "dreamer:run",
      provider: resolved.provider,
      model: llm,
      modelName: model.modelId,
      system,
      messages: [{ role: "user", content: prompt }],
      maxOutputTokens,
      abortSignal: AbortSignal.any([
        signal,
        AbortSignal.timeout(CALL_TIMEOUT_MS),
      ]),
    });
    return { text: turn.content, usage: turn.usage };
  };
}

/** The camelCase setups as one core `AgentSetup`. */
function toCoreSetup(setups: DreamerAgentSetup[]) {
  const ruleFiles: Array<{ label: string; text: string }> = [];
  const skills: Array<Record<string, unknown>> = [];
  const repoRoots: Record<string, string> = {};
  for (const setup of setups) {
    for (const file of setup.ruleFiles) {
      const known = ruleFiles.some(
        (have) => have.label === file.label && have.text === file.text,
      );
      if (!known) ruleFiles.push({ label: file.label, text: file.text });
    }
    for (const skill of setup.skills) {
      if (!skills.some((have) => have.name === skill.name)) {
        skills.push({ ...skill });
      }
    }
    for (const [name, root] of Object.entries(setup.repoRoots)) {
      repoRoots[name] ??= root;
    }
  }
  return { rule_files: ruleFiles, skills, repo_roots: repoRoots };
}

/** The file or skill a proposal changes. */
function targetOf(proposal: CoreProposal): string {
  if (proposal.change === "skill_edit") return proposal.skill;
  if (proposal.change === "new_skill") {
    return proposal.new_skill?.name || proposal.to.path;
  }
  return proposal.to.path;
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

/**
 * `save` run one after the other, each with the state as it is then, so the
 * last one written is the newest.
 */
function serialized(save: () => Promise<void>): () => Promise<void> {
  let saving: Promise<void> = Promise.resolve();
  return () => {
    saving = saving.catch(() => {}).then(save);
    return saving;
  };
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

/** A state the job saved before lanes, mid-run. */
function isLegacyState(state: unknown): boolean {
  const s = state as { version?: unknown; stage?: unknown } | null;
  return s?.version === 1 && (s.stage === "grouper" || s.stage === "curator");
}

function isDoneState(state: unknown): state is DoneState {
  const s = state as Partial<DoneState> | null;
  return (
    (s?.version === 1 || s?.version === STATE_VERSION) &&
    s.stage === "done" &&
    Array.isArray(s.seen)
  );
}
