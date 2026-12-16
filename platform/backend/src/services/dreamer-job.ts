import {
  curatorApply,
  curatorFinish,
  curatorNextCalls,
  curatorStart,
  grouperApply,
  grouperFinish,
  grouperNextCall,
  grouperStart,
  recordEntries,
  systemPrompt,
} from "@archestra/dreamer-rs";
import { createDirectLLMModel } from "@/clients/llm-client";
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
import { dreamerGenerateText } from "@/services/dreamer-llm";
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
 * 0. The Miner reviews those sessions, four at a time, and writes their
 *    records. Uploading a session does not review it: only a run does.
 * 1. The Grouper puts the tasks and problems no earlier run went through
 *    into insights, one call at a time. Earlier insights keep their ids.
 * 2. The Curator finds the lessons of the insights and writes a proposal for
 *    each change, up to four calls at a time.
 * 3. Insights, lessons and proposals are stored in one transaction.
 *
 * The core's state is saved on the run after every answer, so a run whose
 * worker stopped resumes where it was. Prompts and answers are never logged:
 * they hold what people did in their sessions.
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
      try {
        const ask = await resolveModel(run.organizationId);
        // After a lost claim, only a scrubbed run is taken again: one another
        // worker holds is left to it.
        const claimed = await DreamerRunModel.claim(run.id, {
          scrubbed: restarts > 0,
        });
        if (!claimed) return;
        const { claim } = claimed;
        const checkpoint = async (state: JobState) => {
          if (
            !(await DreamerRunModel.saveState({ id: run.id, claim, state }))
          ) {
            throw new RunScrubbedError();
          }
        };
        let state: JobState | null = isJobState(claimed.state)
          ? claimed.state
          : null;
        if (!state) {
          // Evidence retracted since the last run (also by an older worker)
          // leaves before anything is read or mined.
          await dreamerEvidence.reconcile(run.organizationId);
          const sessions = await CodingSessionModel.findForRun(
            run.organizationId,
            run.sessionsLimit,
          );
          await this.mine({
            runId: run.id,
            organizationId: run.organizationId,
            codingSessionIds: sessions.map(({ id }) => id),
            signal,
          });
          state = await this.prepare(
            run.organizationId,
            sessions.map(({ id }) => id),
          );
          await checkpoint(state);
        }
        const calls = new Calls({ runId: run.id, ask });
        const curating =
          state.stage === "grouper"
            ? await this.group({
                organizationId: run.organizationId,
                state,
                calls,
                checkpoint,
                signal,
              })
            : state;
        await this.curate({ state: curating, calls, checkpoint, signal });
        await this.save({
          runId: run.id,
          claim,
          organizationId: run.organizationId,
          state: curating,
        });
        logger.info({ runId: run.id }, "Dreamer run done");
        return;
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof RunScrubbedError && restarts < MAX_RESTARTS) {
          logger.info(
            { runId: run.id },
            "Dreamer run: evidence it read was retracted; starting again",
          );
          continue;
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
        await DreamerRunModel.markFailed({ id: run.id, error: message });
        return;
      }
    }
  }

  /**
   * The Miner goes through each session the run took, a few at a time, and
   * writes the records of what it did not review yet. A stopped run that
   * resumes goes through them again: a session reviewed before costs no
   * call. A session whose review fails keeps the records it had, and the run
   * goes on without the rest of it.
   */
  private async mine(params: {
    runId: string;
    organizationId: string;
    codingSessionIds: string[];
    signal: AbortSignal;
  }): Promise<void> {
    await DreamerRunModel.startMining({
      id: params.runId,
      sessions: params.codingSessionIds.length,
    });
    if (params.codingSessionIds.length === 0) return;
    let ask: MinerAsk;
    try {
      ask = await resolveMiner(params.organizationId);
    } catch (error) {
      if (error instanceof MinerModelError) {
        throw new DreamerRunError(error.message);
      }
      throw error;
    }
    const queue = [...params.codingSessionIds];
    const worker = async () => {
      for (
        let codingSessionId = queue.shift();
        codingSessionId !== undefined;
        codingSessionId = queue.shift()
      ) {
        try {
          await mineSession({ codingSessionId, ask, signal: params.signal });
        } catch (error) {
          if (params.signal.aborted) throw error;
          // The message of the error may quote the session.
          logger.warn(
            {
              runId: params.runId,
              codingSessionId,
              errorName: error instanceof Error ? error.name : typeof error,
            },
            "Dreamer run: the Miner skipped a session",
          );
        }
        await DreamerRunModel.addMined(params.runId);
      }
    };
    await Promise.all(Array.from({ length: MINER_CONCURRENCY }, worker));
  }

  /** The entries of the records of the run's sessions, split into earlier and new, and the Grouper's start. */
  private async prepare(
    organizationId: string,
    codingSessionIds: string[],
  ): Promise<JobState> {
    const records = await DreamerRecordModel.findForJob(
      organizationId,
      codingSessionIds,
    );
    const refs = new Map<string, EntryRef>();
    const byRef = new Map<string, string>();
    const entries: CoreEntry[] = [];
    for (const record of records) {
      const made = JSON.parse(
        recordEntries(
          JSON.stringify({
            tasks: record.tasks.map((task) => ({
              id: task.id,
              did: task.did,
              skill: task.skill ?? "",
              steps: task.steps,
            })),
            problems: record.problems.map((problem) => ({
              id: problem.id,
              what: problem.what,
              quote: problem.quote ?? "",
              skill: problem.skill ?? "",
              needed: problem.needed ?? "",
            })),
          }),
          JSON.stringify({
            session: record.sessionId,
            day: record.day,
            repo: record.repo,
            person: record.userId,
          }),
        ),
      ) as CoreEntry[];
      // The core lists the tasks, then the problems.
      const local = [...record.tasks, ...record.problems].map(({ id }) => id);
      made.forEach((entry, k) => {
        // `<first 8 characters of the session>:<id>`; two sessions that
        // start alike get a number.
        let id = entry.id;
        for (let n = 2; refs.has(id); n++) {
          id = `${entry.id.split(":")[0]}~${n}:${local[k]}`;
        }
        const ref = { recordId: record.id, entryId: local[k] };
        refs.set(id, ref);
        byRef.set(refKey(ref), id);
        entries.push({ ...entry, id });
      });
    }

    const insightIds: Record<string, string> = {};
    const insights = (await DreamerInsightModel.findForJob(organizationId)).map(
      (insight, k) => {
        const key = `I${String(k + 1).padStart(3, "0")}`;
        insightIds[key] = insight.id;
        return {
          id: key,
          what: insight.what,
          entries: insight.entries.flatMap(
            (ref) => byRef.get(refKey(ref)) ?? [],
          ),
        };
      },
    );

    const lastDone = await DreamerRunModel.findLastDoneState(organizationId);
    const earlier = new Set([
      ...insights.flatMap((insight) => insight.entries),
      ...(isDoneState(lastDone) ? lastDone.seen : []).flatMap(
        (key) => byRef.get(key) ?? [],
      ),
    ]);
    const totalSessions = records.length;
    return {
      version: STATE_VERSION,
      stage: "grouper",
      evidence: Object.fromEntries(
        records.map((record) => [record.id, evidenceVersionOf(record)]),
      ),
      refs: Object.fromEntries(refs),
      insightIds,
      entries,
      totalSessions,
      people: [...new Set(records.map((record) => record.userId))],
      grouper: grouperStart(
        JSON.stringify({
          insights,
          earlier: entries.filter((entry) => earlier.has(entry.id)),
          new: entries.filter((entry) => !earlier.has(entry.id)),
          total_sessions: totalSessions,
          thresholds: await coreThresholds(organizationId),
        }),
      ),
    };
  }

  /** The Grouper's calls, one after the other; then the Curator's start. */
  private async group(params: {
    organizationId: string;
    state: GrouperStage;
    calls: Calls;
    checkpoint: (state: JobState) => Promise<void>;
    signal: AbortSignal;
  }): Promise<CuratorStage> {
    const { state, calls, checkpoint, signal } = params;
    for (;;) {
      const call = JSON.parse(grouperNextCall(state.grouper)) as Call | null;
      if (!call) break;
      state.grouper = await calls.answer({
        call,
        signal,
        apply: (answer) => grouperApply(state.grouper, call.id, answer),
      });
      await checkpoint(state);
    }
    const insights = JSON.parse(grouperFinish(state.grouper)) as CoreInsight[];
    const setups = await DreamerSetupModel.findForUsers({
      organizationId: params.organizationId,
      userIds: state.people,
    });
    const next: CuratorStage = {
      version: state.version,
      stage: "curator",
      evidence: state.evidence,
      refs: state.refs,
      insightIds: state.insightIds,
      entries: state.entries,
      totalSessions: state.totalSessions,
      people: state.people,
      insights,
      curator: curatorStart(
        JSON.stringify({
          insights,
          entries: state.entries,
          total_sessions: state.totalSessions,
          setup: toCoreSetup(setups.map(({ setup }) => setup)),
          thresholds: await coreThresholds(params.organizationId),
        }),
      ),
    };
    await checkpoint(next);
    return next;
  }

  /** The Curator's calls, up to CURATOR_CONCURRENCY at a time. */
  private async curate(params: {
    state: CuratorStage;
    calls: Calls;
    checkpoint: (state: JobState) => Promise<void>;
    signal: AbortSignal;
  }): Promise<void> {
    const { state, calls, checkpoint } = params;
    // Saves run one after the other, each with the state as it is then, so
    // the last one written is the newest.
    let saving: Promise<void> = Promise.resolve();
    const save = () => {
      saving = saving.catch(() => {}).then(() => checkpoint(state));
      return saving;
    };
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
          state.curator = await calls.answer({
            call,
            signal,
            apply: (answer) => curatorApply(state.curator, call.id, answer),
          });
          await save();
        },
      });
    }
  }

  /** Store the output and mark the run done. */
  private async save(params: {
    runId: string;
    claim: string;
    organizationId: string;
    state: CuratorStage;
  }): Promise<void> {
    const { state } = params;
    const output = JSON.parse(curatorFinish(state.curator)) as CuratorOutput;
    const byId = new Map(state.entries.map((entry) => [entry.id, entry]));
    const refsOf = (ids: string[]) =>
      [...new Set(ids)].flatMap((id) => state.refs[id] ?? []);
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
    const proposals = output.proposals.flatMap((proposal) => {
      const changeKind = DreamerChangeKindSchema.safeParse(proposal.change);
      if (!changeKind.success) return [];
      for (const lesson of proposal.lessons) {
        addLesson(lesson, proposal.to.scope);
      }
      const repos = new Set(
        proposal.cases.flatMap((id) => byId.get(id)?.repo || []),
      );
      // The lessons are rows of their own.
      const body: Record<string, unknown> = { ...proposal };
      delete body.lessons;
      return [
        {
          changeKind: changeKind.data,
          scope: proposal.to.scope,
          repo: repos.size === 1 ? [...repos][0] : null,
          target: targetOf(proposal),
          body,
          sessionsN: proposal.count.sessions,
          sessionsM: state.totalSessions,
          lessonKeys: proposal.lessons.map((lesson) => lesson.id),
        },
      ];
    });
    const { team_people: teamPeople } = await coreThresholds(
      params.organizationId,
    );
    for (const lesson of output.no_change) {
      addLesson(
        lesson,
        peopleOf(lesson.cases).size >= teamPeople ? "team" : "personal",
      );
    }

    const saved = await DreamerRunModel.saveOutput({
      runId: params.runId,
      claim: params.claim,
      organizationId: params.organizationId,
      evidence: state.evidence ?? null,
      insights: state.insights.map((insight) => ({
        key: insight.id,
        id: state.insightIds[insight.id] ?? null,
        what: insight.what,
        entries: refsOf(insight.entries),
      })),
      lessons,
      proposals,
      state: {
        version: STATE_VERSION,
        stage: "done",
        seen: Object.values(state.refs).map(refKey),
      } satisfies DoneState,
    });
    if (!saved) throw new RunScrubbedError();
  }
}

/**
 * The `dreamer_run` task: run, or resume, one run. The run reports its own
 * failure; a shutdown hands the task back, and the next attempt resumes the
 * run from the state it saved.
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

// === internal ===

const dreamerJob = new DreamerJob();

const STATE_VERSION = 1;
/** Starts over after a retraction scrubbed the run, before it gives up. */
const MAX_RESTARTS = 3;
const CURATOR_CONCURRENCY = 4;
/** Sessions the Miner goes through at once. */
const MINER_CONCURRENCY = 4;
/** One call; the prototype allowed 900 s for one `claude -p`. */
const CALL_TIMEOUT_MS = 15 * 60_000;
const NO_JSON = "ARCHESTRA_DREAMER_NO_JSON";
const NO_MODEL =
  "Dreamer needs the organization's default LLM API key and default model. Set them in the LLM settings and start the run again.";

type EntryRef = { recordId: string; entryId: string };
type Call = { id: string; prompt: string };
type Ask = (params: { prompt: string; signal: AbortSignal }) => Promise<string>;

/** The core's `Entry`. */
type CoreEntry = {
  id: string;
  kind: "task" | "problem";
  session: string;
  day: string;
  repo: string;
  project: string;
  person: string;
  text: string;
  quote: string;
  needed: string;
  skill: string;
};

/** The core's `Insight`. */
type CoreInsight = { id: string; what: string; entries: string[] };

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

/** What a run keeps between its calls, in `dreamer_runs.state`. */
type JobBase = {
  version: typeof STATE_VERSION;
  /**
   * The evidence version of each record the run read; absent in a state
   * saved before versions were kept.
   */
  evidence?: Record<string, DreamerEvidenceVersion>;
  /** The core's entry ids, each with the record entry it is. */
  refs: Record<string, EntryRef>;
  /** The insights of earlier runs: the core's id of each, with its row id. */
  insightIds: Record<string, string>;
  entries: CoreEntry[];
  totalSessions: number;
  /** Whose records are in the run. */
  people: string[];
};
type GrouperStage = JobBase & { stage: "grouper"; grouper: string };
type CuratorStage = JobBase & {
  stage: "curator";
  insights: CoreInsight[];
  curator: string;
};
type JobState = GrouperStage | CuratorStage;
/** A finished run keeps only which record entries it went through. */
type DoneState = {
  version: typeof STATE_VERSION;
  stage: "done";
  seen: string[];
};

/** A failure the run reports as it is: plain, with no session data in it. */
class DreamerRunError extends Error {}

/**
 * The run's state was dropped while the worker held it (a piece it quotes
 * was retracted): the worker starts the run again from its records.
 */
class RunScrubbedError extends Error {}

/** The model calls of one run, and what to do with an answer with no JSON. */
class Calls {
  constructor(private readonly params: { runId: string; ask: Ask }) {}

  /**
   * Ask the call and apply the answer. An answer with no JSON object is
   * asked once more; a second one fails the run.
   */
  async answer(params: {
    call: Call;
    signal: AbortSignal;
    apply: (answer: string) => string;
  }): Promise<string> {
    const { call, signal, apply } = params;
    const { runId, ask } = this.params;
    for (let attempt = 1; ; attempt++) {
      const started = Date.now();
      let answer: string;
      try {
        answer = await ask({ prompt: call.prompt, signal });
      } catch (error) {
        if (signal.aborted) throw error;
        throw new DreamerRunError(
          `The model call ${call.id} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      logger.debug(
        {
          runId,
          callId: call.id,
          promptChars: call.prompt.length,
          answerChars: answer.length,
          ms: Date.now() - started,
        },
        "Dreamer model call",
      );
      try {
        const applied = apply(answer);
        await DreamerRunModel.addCall(runId);
        return applied;
      } catch (error) {
        const code = codeOf(error);
        if (code === NO_JSON && attempt === 1) {
          logger.info(
            { runId, callId: call.id },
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
 * A model call with the organization's default LLM key and the run's model
 * of the dreamer settings (else the organization's default model).
 */
async function resolveModel(organizationId: string): Promise<Ask> {
  const chosen = await resolveDreamerModel(organizationId, "run");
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
  return ({ prompt, signal }) =>
    dreamerGenerateText({
      source: "dreamer:run",
      provider: resolved.provider,
      model: llm,
      modelName: model.modelId,
      system,
      prompt,
      maxOutputTokens,
      abortSignal: AbortSignal.any([
        signal,
        AbortSignal.timeout(CALL_TIMEOUT_MS),
      ]),
    });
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

function refKey(ref: EntryRef): string {
  return `${ref.recordId}:${ref.entryId}`;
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

function isDoneState(state: unknown): state is DoneState {
  const s = state as Partial<DoneState> | null;
  return (
    s?.version === STATE_VERSION && s.stage === "done" && Array.isArray(s.seen)
  );
}
