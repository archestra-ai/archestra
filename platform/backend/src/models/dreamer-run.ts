import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  lt,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import db, { schema, type Transaction, withDbTransaction } from "@/database";
import type { TaskClaim } from "@/types";
import type {
  DreamerChangeKind,
  DreamerCitation,
  DreamerLessonChangeKind,
  DreamerPromptHash,
  DreamerProposalBody,
  DreamerRunStage,
  DreamerScope,
} from "@/types/dreamer";
import {
  type DreamerEvidenceVersion,
  dreamerWithdrawnSql,
  evidenceVersionOf,
  lockDreamerOrganization,
} from "./dreamer-evidence";
import { idArrayCondition } from "./id-array-condition";
import TaskModel from "./task";

/** Runs are the organization's: anyone who reads dreamer sees them all. */
class DreamerRunModel {
  /**
   * A new queued run, numbered after the organization's last run. A lock per
   * organization keeps two runs started at once from taking the same number.
   */
  static async create(params: NewRun): Promise<{ id: string; seq: number }> {
    return withDbTransaction(async (tx) => {
      await lockDreamerOrganization(tx, params.organizationId);
      return insertRun(tx, params);
    });
  }

  /**
   * A new queued run, unless another run of the organization is queued or
   * running: then null. A run that has not moved for `staleAfterMs` stopped
   * without finishing (its worker is gone); it is marked failed and does not
   * count.
   */
  static async createIfIdle(
    params: NewRun & { staleAfterMs: number },
  ): Promise<{ id: string; seq: number } | null> {
    const { staleAfterMs, ...run } = params;
    return withDbTransaction(async (tx) => {
      await lockDreamerOrganization(tx, run.organizationId);
      const table = schema.dreamerRunsTable;
      const active = and(
        eq(table.organizationId, run.organizationId),
        inArray(table.status, ["queued", "running"]),
      );
      await tx
        .update(table)
        .set({
          status: "failed",
          error: "The run stopped without finishing",
          finishedAt: new Date(),
          // A failed run never resumes: the state, which quotes sessions, goes.
          state: null,
          claimToken: null,
        })
        .where(
          and(active, lt(table.updatedAt, new Date(Date.now() - staleAfterMs))),
        );
      const [busy] = await tx
        .select({ id: table.id })
        .from(table)
        .where(active)
        .limit(1);
      if (busy) return null;
      return insertRun(tx, run);
    });
  }

  /** The organization's runs, the newest first. */
  static async findAll(params: { organizationId: string }) {
    return db
      .select(runColumns)
      .from(schema.dreamerRunsTable)
      .leftJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.dreamerRunsTable.startedByUserId),
      )
      .where(eq(schema.dreamerRunsTable.organizationId, params.organizationId))
      .orderBy(desc(schema.dreamerRunsTable.seq));
  }

  static async findById(params: { organizationId: string; id: string }) {
    const [run] = await db
      .select(runColumns)
      .from(schema.dreamerRunsTable)
      .leftJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.dreamerRunsTable.startedByUserId),
      )
      .where(
        and(
          eq(schema.dreamerRunsTable.id, params.id),
          eq(schema.dreamerRunsTable.organizationId, params.organizationId),
        ),
      )
      .limit(1);
    return run ?? null;
  }

  /** The organization's last run that finished, or null before the first. */
  static async findLastDone(
    organizationId: string,
  ): Promise<{ id: string; seq: number } | null> {
    const table = schema.dreamerRunsTable;
    const [run] = await db
      .select({ id: table.id, seq: table.seq })
      .from(table)
      .where(
        and(eq(table.organizationId, organizationId), eq(table.status, "done")),
      )
      .orderBy(desc(table.seq))
      .limit(1);
    return run ?? null;
  }

  // --- For the dreamer job ---

  /** The run with the job's own state. */
  static async findForJob(id: string) {
    const table = schema.dreamerRunsTable;
    const [run] = await db
      .select({
        id: table.id,
        organizationId: table.organizationId,
        status: table.status,
        state: table.state,
        sessionsLimit: table.sessionsLimit,
        startedAt: table.startedAt,
      })
      .from(table)
      .where(eq(table.id, id))
      .limit(1);
    return run ?? null;
  }

  /** The job's state of the organization's last run that finished. */
  static async findLastDoneState(organizationId: string) {
    const table = schema.dreamerRunsTable;
    const [run] = await db
      .select({ state: table.state })
      .from(table)
      .where(
        and(eq(table.organizationId, organizationId), eq(table.status, "done")),
      )
      .orderBy(desc(table.seq))
      .limit(1);
    return run?.state ?? null;
  }

  /**
   * The Miner's step begins (again, when a stopped run resumes): the run took
   * `sessions` uploaded sessions, and none is gone through yet. Like every
   * write of the job below, it writes nothing once the worker lost `claim`.
   */
  static async startMining(
    params: RunHold & { sessions: number },
  ): Promise<void> {
    await fenced(params.task, false, async (tx) => {
      await tx
        .update(schema.dreamerRunsTable)
        .set({
          stage: "miner",
          sessions: params.sessions,
          sessionsMined: 0,
          sessionsSucceeded: 0,
          sessionsSkipped: 0,
          sessionsFailed: 0,
        })
        .where(held(params));
      return true;
    });
  }

  /**
   * Count one more session the Miner went through, by how it ended. False
   * when the worker no longer holds the run.
   */
  static async addMined(params: {
    id: string;
    claim: string;
    outcome: "succeeded" | "skipped" | "failed";
  }): Promise<boolean> {
    const table = schema.dreamerRunsTable;
    const plusOne = (column: SQLWrapper) => sql`coalesce(${column}, 0) + 1`;
    const increment = (() => {
      switch (params.outcome) {
        case "succeeded":
          return { sessionsSucceeded: plusOne(table.sessionsSucceeded) };
        case "skipped":
          return { sessionsSkipped: plusOne(table.sessionsSkipped) };
        case "failed":
          return { sessionsFailed: plusOne(table.sessionsFailed) };
      }
    })();
    const counted = await db
      .update(table)
      .set({ sessionsMined: sql`${table.sessionsMined} + 1`, ...increment })
      .where(held(params))
      .returning({ id: table.id });
    return counted.length > 0;
  }

  /** Add the tokens of one model call to its step's. */
  static async addTokens(params: {
    id: string;
    claim: string;
    stage: DreamerRunStage;
    usage: { inputTokens: number; outputTokens: number };
  }): Promise<void> {
    // One statement, so calls that end at once add up.
    await db
      .update(schema.dreamerRunsTable)
      .set({ stageTokens: plusTokens(params.stage, params.usage) })
      .where(held(params));
  }

  /**
   * The worker takes the run: it is running, under a new claim, from the
   * state it has now (null: from its records). Null when the run is over.
   * Retracting a piece the state quotes drops the state and the claim, so a
   * worker still holding the old state can save nothing more. With
   * `scrubbed`, only a run left with no claim (by such a retraction): a
   * worker that lost its claim to another one does not take it back. With
   * `task`, only while that claim still holds the run's task, checked in the
   * same transaction: a worker whose task was swept and taken by another
   * never takes the run from the worker that holds it now.
   */
  static async claim(
    id: string,
    options: { scrubbed?: boolean; task?: TaskClaim } = {},
  ): Promise<{ claim: string; state: Record<string, unknown> | null } | null> {
    const table = schema.dreamerRunsTable;
    return withDbTransaction(async (tx) => {
      if (options.task && !(await TaskModel.lockHeld(tx, options.task))) {
        return null;
      }
      const [run] = await tx
        .update(table)
        .set({ status: "running", claimToken: randomUUID() })
        .where(
          and(
            eq(table.id, id),
            inArray(table.status, ["queued", "running"]),
            options.scrubbed ? isNull(table.claimToken) : undefined,
          ),
        )
        .returning({ claim: table.claimToken, state: table.state });
      return run?.claim ? { claim: run.claim, state: run.state } : null;
    });
  }

  /**
   * Keep the job's state, so a stopped run resumes from it, and its step.
   * False, and nothing kept, when the worker no longer holds the claim.
   *
   * A state quotes the records it read (`records`). When one of them was
   * taken back since (gone or tombstoned), the state is not kept: the run
   * loses its state and its claim, as a retraction that found the state
   * would have left it, and starts again from its records. The run's row is
   * locked first, so a retraction (which locks it before it deletes)
   * either finds this state or is seen by this check.
   */
  static async saveState(
    params: RunHold & {
      state: Record<string, unknown> & { stage: DreamerRunStage };
      records: readonly string[];
      /**
       * Tokens counted with this state, in the same write: a state that marks
       * answers as counted is saved with their tokens or not at all.
       */
      addTokens?: { inputTokens: number; outputTokens: number };
    },
  ): Promise<boolean> {
    const table = schema.dreamerRunsTable;
    const { state, addTokens } = params;
    return fenced(params.task, false, async (tx) => {
      const [run] = await tx
        .select({ organizationId: table.organizationId })
        .from(table)
        .where(held(params))
        .for("update");
      if (!run) return false;
      const records = [...new Set(params.records)];
      const standing = await standingRecords(tx, {
        organizationId: run.organizationId,
        recordIds: records,
        evidence: null,
        lock: false,
        promptHashes: false,
      });
      if (standing.size < records.length) {
        await tx
          .update(table)
          .set({ state: null, claimToken: null })
          .where(eq(table.id, params.id));
        return false;
      }
      await tx
        .update(table)
        .set({
          state,
          stage: state.stage,
          ...(addTokens
            ? { stageTokens: plusTokens(state.stage, addTokens) }
            : {}),
        })
        .where(eq(table.id, params.id));
      return true;
    });
  }

  /**
   * The worker still holds the run and is waiting: the run counts as moving
   * (not stale) with its state untouched. False when the claim is lost.
   */
  static async touch(params: RunHold): Promise<boolean> {
    return fenced(params.task, false, async (tx) => {
      const touched = await tx
        .update(schema.dreamerRunsTable)
        .set({ updatedAt: new Date() })
        .where(held(params))
        .returning({ id: schema.dreamerRunsTable.id });
      return touched.length > 0;
    });
  }

  /** Count one more model call of the run. */
  static async addCall(params: { id: string; claim: string }): Promise<void> {
    await db
      .update(schema.dreamerRunsTable)
      .set({ callsDone: sql`${schema.dreamerRunsTable.callsDone} + 1` })
      .where(held(params));
  }

  /**
   * The run failed: it never resumes, so its state, which quotes sessions,
   * goes. With a `claim`, only while that worker still holds the run (one
   * that lost it fails nothing); with null, only while no worker does. With
   * `task`, only while that claim still holds the run's task (`fenced`).
   * Whether it failed the run.
   */
  static async markFailed(params: {
    id: string;
    error: string;
    claim?: string | null;
    task?: TaskClaim;
  }): Promise<boolean> {
    const table = schema.dreamerRunsTable;
    return fenced(params.task, false, async (tx) => {
      const failed = await tx
        .update(table)
        .set({
          status: "failed",
          error: params.error,
          finishedAt: new Date(),
          state: null,
          claimToken: null,
        })
        .where(
          and(
            eq(table.id, params.id),
            inArray(table.status, ["queued", "running"]),
            params.claim === undefined
              ? undefined
              : params.claim === null
                ? isNull(table.claimToken)
                : eq(table.claimToken, params.claim),
          ),
        )
        .returning({ id: table.id });
      return failed.length > 0;
    });
  }

  /**
   * Store what the run found and mark it done, in one transaction: a run
   * that stops halfway stores nothing and stores it all on its next attempt.
   * An insight with an `id` is one of an earlier run and keeps it; one
   * without is new. `key`s are the run's own names for its insights and
   * lessons, which lessons and proposals refer to.
   *
   * Only evidence that still stands is published: a record that is gone,
   * tombstoned, or whose entries changed since the run read it (its version
   * in `evidence`; null for a run from before versions, which checks only
   * that the record is there) is dropped from every insight and lesson, and a
   * proposal that cites one is not kept: its support, audience and body were
   * measured with it. Each proposal's citations are snapshotted. The records that stand are locked
   * (`FOR SHARE`) until the output is stored: a record published over
   * meanwhile waits, and then takes its changed entries out of what was
   * linked. `state` is the done run's state, of the records that stood.
   * False, and nothing stored, when the worker no longer holds the claim.
   */
  static async saveOutput(params: {
    runId: string;
    claim: string;
    /** The claim of the run's task, as for every write of the job (`fenced`). */
    task?: TaskClaim;
    organizationId: string;
    evidence: Record<string, DreamerEvidenceVersion> | null;
    /**
     * `existing`: an insight of an earlier run, which gets `entries` added;
     * else a new one, stored under `id` (one that went meanwhile is stored
     * anew under it too).
     */
    insights: Array<{
      key: string;
      id: string;
      existing: boolean;
      what: string;
      entries: EntryRef[];
    }>;
    lessons: Array<{
      key: string;
      text: string;
      changeKind: DreamerLessonChangeKind;
      skill: string | null;
      scope: DreamerScope;
      whyNone: string | null;
      insightKeys: string[];
      entries: EntryRef[];
    }>;
    proposals: Array<{
      changeKind: DreamerChangeKind;
      scope: DreamerScope;
      repo: string | null;
      target: string;
      body: DreamerProposalBody;
      sessionsN: number;
      sessionsM: number;
      fingerprint: string;
      intentKey: string;
      /** Each with the record it reads: one no longer standing is dropped. */
      citations: Array<DreamerCitation & { recordId: string }>;
      lessonKeys: string[];
    }>;
    state: (standing: ReadonlySet<string>) => Record<string, unknown>;
    /** What the run could not do, kept on the done run for people to read. */
    notice?: string | null;
  }): Promise<boolean> {
    const { runId, organizationId } = params;
    // A millisecond apart: the read side sorts by creation time, and so
    // keeps the job's order.
    const base = Date.now();
    return fenced(params.task, false, async (tx) => {
      const runs = schema.dreamerRunsTable;
      const [held] = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.id, runId),
            eq(runs.status, "running"),
            eq(runs.claimToken, params.claim),
          ),
        )
        .for("update");
      if (!held) return false;

      const standing = await standingRecords(tx, {
        organizationId,
        // Every record the run read: its done state marks only what stood.
        recordIds: [
          ...new Set([
            ...Object.keys(params.evidence ?? {}),
            ...[...params.insights, ...params.lessons].flatMap((item) =>
              item.entries.map((entry) => entry.recordId),
            ),
            ...params.proposals.flatMap((proposal) =>
              proposal.citations.map((citation) => citation.recordId),
            ),
          ]),
        ],
        evidence: params.evidence,
        lock: true,
        promptHashes: true,
      });
      const stands = (entries: EntryRef[]) =>
        entries.filter((entry) => standing.has(entry.recordId));
      const earlier = await existingInsights(
        tx,
        params.insights.flatMap((insight) =>
          insight.existing ? [insight.id] : [],
        ),
      );

      const insightIds = new Map<string, string>();
      for (const [k, insight] of params.insights.entries()) {
        const entries = stands(insight.entries);
        const { id } = insight;
        const kept = insight.existing && earlier.has(id);
        if (!kept) {
          // A new insight with no evidence left is not kept.
          if (entries.length === 0) continue;
          await tx.insert(schema.dreamerInsightsTable).values({
            id,
            organizationId,
            what: insight.what,
            createdRunId: runId,
            updatedRunId: runId,
            createdAt: new Date(base + k),
          });
        }
        insightIds.set(insight.key, id);
        if (entries.length === 0) continue;
        const added = await tx
          .insert(schema.dreamerInsightEntriesTable)
          .values(
            entries.map((entry) => ({
              ...entry,
              insightId: id,
              addedRunId: runId,
            })),
          )
          .onConflictDoNothing()
          .returning({ entryId: schema.dreamerInsightEntriesTable.entryId });
        if (kept && added.length > 0) {
          await tx
            .update(schema.dreamerInsightsTable)
            .set({ updatedRunId: runId })
            .where(eq(schema.dreamerInsightsTable.id, id));
        }
      }

      const lessonIds = new Map<string, string>();
      for (const [k, lesson] of params.lessons.entries()) {
        const [row] = await tx
          .insert(schema.dreamerLessonsTable)
          .values({
            organizationId,
            runId,
            text: lesson.text,
            changeKind: lesson.changeKind,
            skill: lesson.skill,
            scope: lesson.scope,
            whyNone: lesson.whyNone,
            createdAt: new Date(base + k),
          })
          .returning({ id: schema.dreamerLessonsTable.id });
        lessonIds.set(lesson.key, row.id);
        const insights = lesson.insightKeys.flatMap((key) => {
          const insightId = insightIds.get(key);
          if (insightId) return [{ lessonId: row.id, insightId }];
          if (params.insights.some((insight) => insight.key === key)) return [];
          throw new Error(`The run's output names an unknown insight ${key}`);
        });
        if (insights.length > 0) {
          await tx
            .insert(schema.dreamerLessonInsightsTable)
            .values(insights)
            .onConflictDoNothing();
        }
        const entries = stands(lesson.entries);
        if (entries.length > 0) {
          await tx
            .insert(schema.dreamerLessonEntriesTable)
            .values(entries.map((entry) => ({ ...entry, lessonId: row.id })))
            .onConflictDoNothing();
        }
      }

      for (const [
        k,
        { lessonKeys, citations, ...proposal },
      ] of params.proposals.entries()) {
        // Each with the prompts its record holds: a retraction of them
        // finds it after the record is gone (`dreamerEvidence.retract`).
        const cited = citations.flatMap(({ recordId, ...citation }) => {
          const promptHashes = standing.get(recordId);
          return promptHashes === undefined
            ? []
            : [{ ...citation, promptHashes }];
        });
        // Its support, audience and body were measured on every piece it
        // cites: evidence withdrawn or changed since takes it along. A later
        // run may propose it again from what stands then.
        if (cited.length === 0 || cited.length < citations.length) continue;
        const [row] = await tx
          .insert(schema.dreamerProposalsTable)
          .values({
            ...proposal,
            citations: cited,
            organizationId,
            runId,
            createdAt: new Date(base + k),
          })
          .returning({ id: schema.dreamerProposalsTable.id });
        const links = lessonKeys.map((key) => ({
          proposalId: row.id,
          lessonId: required(lessonIds, key, "lesson"),
        }));
        if (links.length > 0) {
          await tx
            .insert(schema.dreamerProposalLessonsTable)
            .values(links)
            .onConflictDoNothing();
        }
      }
      await tx
        .update(runs)
        .set({
          status: "done",
          error: params.notice ?? null,
          state: params.state(new Set(standing.keys())),
          claimToken: null,
          finishedAt: new Date(),
        })
        .where(eq(runs.id, runId));
      return true;
    });
  }
}

export default DreamerRunModel;

// === internal ===

type NewRun = {
  organizationId: string;
  startedByUserId: string | null;
  pipelineVersion: string;
  sessionsLimit?: number | null;
};

type EntryRef = { recordId: string; entryId: string };

/** `stage_tokens` with `usage` added to the stage's, in one expression. */
function plusTokens(
  stage: DreamerRunStage,
  usage: { inputTokens: number; outputTokens: number },
) {
  const column = schema.dreamerRunsTable.stageTokens;
  return sql`jsonb_set(
    coalesce(${column}, '{}'::jsonb),
    array[${stage}::text],
    jsonb_build_object(
      'input', coalesce((${column} -> ${stage} ->> 'input')::bigint, 0) + ${usage.inputTokens},
      'output', coalesce((${column} -> ${stage} ->> 'output')::bigint, 0) + ${usage.outputTokens}
    )
  )`;
}

/**
 * Who writes to a run: the worker of `claim`, and with `task`, only while
 * that claim still holds the run's task (`fenced`).
 */
type RunHold = { id: string; claim: string; task?: TaskClaim };

/**
 * `write` in one transaction, after the task's row is locked and found still
 * held by `task` (the fence `claim` takes too, in the same order: task, then
 * run): a worker whose task was swept writes nothing to the run, even before
 * another worker claims it. `lost` when the claim does not hold the task.
 */
async function fenced<T>(
  task: TaskClaim | undefined,
  lost: T,
  write: (tx: Transaction) => Promise<T>,
): Promise<T> {
  return withDbTransaction(async (tx) => {
    if (task && !(await TaskModel.lockHeld(tx, task))) return lost;
    return write(tx);
  });
}

/** The run, while the worker of `claim` holds it. */
function held(params: { id: string; claim: string }) {
  const table = schema.dreamerRunsTable;
  return and(
    eq(table.id, params.id),
    eq(table.status, "running"),
    eq(table.claimToken, params.claim),
  );
}

/** Everything but the job's own state, which is the job's alone. */
const runColumns = {
  id: schema.dreamerRunsTable.id,
  seq: schema.dreamerRunsTable.seq,
  status: schema.dreamerRunsTable.status,
  pipelineVersion: schema.dreamerRunsTable.pipelineVersion,
  error: schema.dreamerRunsTable.error,
  startedByUserId: schema.dreamerRunsTable.startedByUserId,
  startedByName: schema.usersTable.name,
  startedAt: schema.dreamerRunsTable.startedAt,
  finishedAt: schema.dreamerRunsTable.finishedAt,
  sessionsLimit: schema.dreamerRunsTable.sessionsLimit,
  sessions: schema.dreamerRunsTable.sessions,
  sessionsMined: schema.dreamerRunsTable.sessionsMined,
  stage: schema.dreamerRunsTable.stage,
  callsDone: schema.dreamerRunsTable.callsDone,
};

async function insertRun(tx: Transaction, params: NewRun) {
  const table = schema.dreamerRunsTable;
  const [last] = await tx
    .select({ seq: sql<number>`coalesce(max(${table.seq}), 0)` })
    .from(table)
    .where(eq(table.organizationId, params.organizationId));
  const [run] = await tx
    .insert(table)
    .values({ ...params, seq: Number(last?.seq ?? 0) + 1 })
    .returning({ id: table.id, seq: table.seq });
  return run;
}

/**
 * The records among `recordIds` whose evidence still stands: there, not
 * tombstoned, and (with `evidence`) as the run read them; each with the
 * hashes of its prompts when `promptHashes` asks for them (else null). With
 * `lock`, they are locked `FOR SHARE` in id order until the transaction
 * ends. Without `evidence`, the entries are not read: a checkpoint checks
 * that its records are there, not what they say.
 */
async function standingRecords(
  tx: Transaction,
  params: {
    organizationId: string;
    recordIds: string[];
    evidence: Record<string, DreamerEvidenceVersion> | null;
    lock: boolean;
    promptHashes: boolean;
  },
): Promise<Map<string, DreamerPromptHash[] | null>> {
  if (params.recordIds.length === 0) return new Map();
  const records = schema.dreamerRecordsTable;
  const where = and(
    idArrayCondition(records.id, params.recordIds),
    eq(records.organizationId, params.organizationId),
    sql`not ${dreamerWithdrawnSql({
      organizationId: records.organizationId,
      userId: records.userId,
      pieceKey: records.sessionId,
      promptHashes: records.promptHashes,
    })}`,
  );
  const { evidence } = params;
  const promptHashes = params.promptHashes
    ? records.promptHashes
    : sql<DreamerPromptHash[] | null>`null`;
  if (evidence === null) {
    const query = tx
      .select({ id: records.id, promptHashes })
      .from(records)
      .where(where)
      .orderBy(asc(records.id));
    const rows = await (params.lock ? query.for("share") : query);
    return new Map(rows.map((row) => [row.id, row.promptHashes]));
  }
  const query = tx
    .select({
      id: records.id,
      repo: records.repo,
      day: records.day,
      tasks: records.tasks,
      problems: records.problems,
      promptHashes,
    })
    .from(records)
    .where(where)
    .orderBy(asc(records.id));
  const rows = await (params.lock ? query.for("share") : query);
  return new Map(
    rows
      .filter((row) => evidence[row.id] === evidenceVersionOf(row))
      .map((row) => [row.id, row.promptHashes]),
  );
}

/** The insights among `ids` that are still there. */
async function existingInsights(
  tx: Transaction,
  ids: string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await tx
    .select({ id: schema.dreamerInsightsTable.id })
    .from(schema.dreamerInsightsTable)
    .where(inArray(schema.dreamerInsightsTable.id, ids));
  return new Set(rows.map((row) => row.id));
}

function required(ids: Map<string, string>, key: string, what: string) {
  const id = ids.get(key);
  if (!id) throw new Error(`The run's output names an unknown ${what} ${key}`);
  return id;
}
