import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import db, { schema, type Transaction, withDbTransaction } from "@/database";
import type {
  DreamerChangeKind,
  DreamerLessonChangeKind,
  DreamerProposalBody,
  DreamerRunStage,
  DreamerScope,
} from "@/types/dreamer";

/** Runs are the organization's: anyone who reads dreamer sees them all. */
class DreamerRunModel {
  /**
   * A new queued run, numbered after the organization's last run. A lock per
   * organization keeps two runs started at once from taking the same number.
   */
  static async create(params: NewRun): Promise<{ id: string; seq: number }> {
    return withDbTransaction(async (tx) => {
      await lockOrganization(tx, params.organizationId);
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
      await lockOrganization(tx, run.organizationId);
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
   * `sessions` uploaded sessions, and none is gone through yet.
   */
  static async startMining(params: {
    id: string;
    sessions: number;
  }): Promise<void> {
    await db
      .update(schema.dreamerRunsTable)
      .set({ stage: "miner", sessions: params.sessions, sessionsMined: 0 })
      .where(eq(schema.dreamerRunsTable.id, params.id));
  }

  /** Count one more session the Miner went through. */
  static async addMined(id: string): Promise<void> {
    await db
      .update(schema.dreamerRunsTable)
      .set({
        sessionsMined: sql`${schema.dreamerRunsTable.sessionsMined} + 1`,
      })
      .where(eq(schema.dreamerRunsTable.id, id));
  }

  /** Keep the job's state, so a stopped run resumes from it, and its step. */
  static async saveState(params: {
    id: string;
    state: Record<string, unknown> & { stage: DreamerRunStage };
  }): Promise<void> {
    await db
      .update(schema.dreamerRunsTable)
      .set({ state: params.state, stage: params.state.stage })
      .where(eq(schema.dreamerRunsTable.id, params.id));
  }

  /** Count one more model call of the run. */
  static async addCall(id: string): Promise<void> {
    await db
      .update(schema.dreamerRunsTable)
      .set({ callsDone: sql`${schema.dreamerRunsTable.callsDone} + 1` })
      .where(eq(schema.dreamerRunsTable.id, id));
  }

  static async markRunning(id: string): Promise<void> {
    await db
      .update(schema.dreamerRunsTable)
      .set({ status: "running" })
      .where(
        and(
          eq(schema.dreamerRunsTable.id, id),
          eq(schema.dreamerRunsTable.status, "queued"),
        ),
      );
  }

  static async markFailed(params: { id: string; error: string }) {
    await db
      .update(schema.dreamerRunsTable)
      .set({ status: "failed", error: params.error, finishedAt: new Date() })
      .where(
        and(
          eq(schema.dreamerRunsTable.id, params.id),
          inArray(schema.dreamerRunsTable.status, ["queued", "running"]),
        ),
      );
  }

  /**
   * Store what the run found and mark it done, in one transaction: a run
   * that stops halfway stores nothing and stores it all on its next attempt.
   * An insight with an `id` is one of an earlier run and keeps it; one
   * without is new. `key`s are the run's own names for its insights and
   * lessons, which lessons and proposals refer to.
   */
  static async saveOutput(params: {
    runId: string;
    organizationId: string;
    insights: Array<{
      key: string;
      id: string | null;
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
      lessonKeys: string[];
    }>;
    state: Record<string, unknown>;
  }): Promise<void> {
    const { runId, organizationId } = params;
    // A millisecond apart: the read side sorts by creation time, and so
    // keeps the job's order.
    const base = Date.now();
    await withDbTransaction(async (tx) => {
      const insightIds = new Map<string, string>();
      for (const [k, insight] of params.insights.entries()) {
        let id = insight.id;
        if (id === null) {
          const [row] = await tx
            .insert(schema.dreamerInsightsTable)
            .values({
              organizationId,
              what: insight.what,
              createdRunId: runId,
              updatedRunId: runId,
              createdAt: new Date(base + k),
            })
            .returning({ id: schema.dreamerInsightsTable.id });
          id = row.id;
        }
        insightIds.set(insight.key, id);
        if (insight.entries.length === 0) continue;
        const added = await tx
          .insert(schema.dreamerInsightEntriesTable)
          .values(
            insight.entries.map((entry) => ({
              ...entry,
              insightId: id,
              addedRunId: runId,
            })),
          )
          .onConflictDoNothing()
          .returning({ entryId: schema.dreamerInsightEntriesTable.entryId });
        if (insight.id !== null && added.length > 0) {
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
        const insights = lesson.insightKeys.map((key) => ({
          lessonId: row.id,
          insightId: required(insightIds, key, "insight"),
        }));
        if (insights.length > 0) {
          await tx
            .insert(schema.dreamerLessonInsightsTable)
            .values(insights)
            .onConflictDoNothing();
        }
        if (lesson.entries.length > 0) {
          await tx
            .insert(schema.dreamerLessonEntriesTable)
            .values(
              lesson.entries.map((entry) => ({ ...entry, lessonId: row.id })),
            )
            .onConflictDoNothing();
        }
      }

      for (const [
        k,
        { lessonKeys, ...proposal },
      ] of params.proposals.entries()) {
        const [row] = await tx
          .insert(schema.dreamerProposalsTable)
          .values({
            ...proposal,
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
        .update(schema.dreamerRunsTable)
        .set({
          status: "done",
          error: null,
          state: params.state,
          finishedAt: new Date(),
        })
        .where(eq(schema.dreamerRunsTable.id, runId));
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

async function lockOrganization(tx: Transaction, organizationId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`dreamer_runs:${organizationId}`}, 0))`,
  );
}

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

function required(ids: Map<string, string>, key: string, what: string) {
  const id = ids.get(key);
  if (!id) throw new Error(`The run's output names an unknown ${what} ${key}`);
  return id;
}
