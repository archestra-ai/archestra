import { randomUUID } from "node:crypto";
import type {
  NocturneChangeKind,
  NocturneInsightKind,
  NocturneInsightQuote,
  NocturneProposalBody,
  NocturneRunProgress,
  NocturneRunStage,
  NocturneScope,
  NocturneSkipReason,
} from "@archestra/shared/nocturne";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  lt,
  ne,
  notExists,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import db, { schema, type Transaction, withDbTransaction } from "@/database";
import type { TaskClaim } from "@/types";
import type {
  NocturneCitation,
  NocturnePromptHash,
  NocturneTokenStage,
} from "@/types/nocturne";
import { idArrayCondition } from "./id-array-condition";
import {
  type NocturneEvidenceVersion,
  nocturneWithdrawnSql,
  evidenceVersionOf,
  lockNocturneOrganization,
} from "./nocturne-evidence";
import {
  NocturneLostClaim,
  type NocturneRunLease,
  nocturneTransaction,
  holdRun,
  holdRunTask,
} from "./nocturne-write";
import TaskModel from "./task";

/** Runs are the organization's: anyone who reads nocturne sees them all. */
class NocturneRunModel {
  /**
   * A new queued run, numbered after the organization's last run. A lock per
   * organization keeps two runs started at once from taking the same number.
   */
  static async create(params: NewRun): Promise<{ id: string; seq: number }> {
    return withDbTransaction(async (tx) => {
      await lockNocturneOrganization(tx, params.organizationId);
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
      await lockNocturneOrganization(tx, run.organizationId);
      const table = schema.nocturneRunsTable;
      const active = and(
        eq(table.organizationId, run.organizationId),
        inArray(table.status, ["queued", "running"]),
      );
      await tx
        .update(table)
        .set(failedRun("The run stopped without finishing"))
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
    return selectRuns()
      .where(eq(schema.nocturneRunsTable.organizationId, params.organizationId))
      .orderBy(desc(schema.nocturneRunsTable.seq));
  }

  static async findById(params: { organizationId: string; id: string }) {
    const [row] = await db
      .select({ ...runColumns, state: schema.nocturneRunsTable.state })
      .from(schema.nocturneRunsTable)
      .leftJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.nocturneRunsTable.startedByUserId),
      )
      .where(
        and(
          eq(schema.nocturneRunsTable.id, params.id),
          eq(schema.nocturneRunsTable.organizationId, params.organizationId),
        ),
      )
      .limit(1);
    if (!row) return null;
    const { state, ...run } = row;
    return { ...run, progress: summarizeRunProgress(state) };
  }

  /** The organization's last run that finished, or null before the first. */
  static async findLastDone(
    organizationId: string,
  ): Promise<{ id: string; seq: number } | null> {
    const table = schema.nocturneRunsTable;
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

  // --- For the nocturne job ---

  /** The job's state of the organization's last run that finished. */
  static async findLastDoneState(organizationId: string) {
    const table = schema.nocturneRunsTable;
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

  /** The run with the job's own state. */
  static async findForJob(id: string) {
    const table = schema.nocturneRunsTable;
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

  /**
   * The Miner's step begins (again, when a stopped run resumes): the run took
   * `sessions` uploaded sessions, and none is gone through yet. Like every
   * write of the job below, it is `fenced`: a worker that lost the run
   * writes nothing and gets `NocturneLostClaim`.
   */
  static async startMining(
    params: NocturneRunLease & { sessions: number },
  ): Promise<void> {
    await fenced(params, async (tx) => {
      await tx
        .update(schema.nocturneRunsTable)
        .set({
          stage: "miner",
          sessions: params.sessions,
          sessionsMined: 0,
          sessionsSucceeded: 0,
          sessionsSkipped: 0,
          sessionsFailed: 0,
        })
        .where(eq(schema.nocturneRunsTable.id, params.id));
    });
  }

  /**
   * Count a System-1 decision call's tokens under `decision`; not in
   * `calls_done`, which counts the stages' model calls.
   */
  static async addDecisionCall(
    params: NocturneRunLease & { usage: TokenUsage },
  ): Promise<void> {
    await fenced(params, async (tx) => {
      await tx
        .update(schema.nocturneRunsTable)
        .set(plusCalls("decision", { calls: 0, usage: params.usage }))
        .where(eq(schema.nocturneRunsTable.id, params.id));
    });
  }

  /**
   * Whether the worker still holds the run, before it pays for a model call:
   * `NocturneLostClaim` when it does not.
   */
  static async admit(lease: NocturneRunLease): Promise<void> {
    await fenced(lease, async () => {});
  }

  /**
   * `admit`, and which of `recordIds` still stand, as a checkpoint checks
   * them: a call that sends what the run read of a record sends nothing of
   * one taken back since. The run's state may not quote them yet, so a
   * retraction need not have taken the claim.
   */
  static async admitRecords(
    lease: NocturneRunLease,
    recordIds: readonly string[],
  ): Promise<Set<string>> {
    return fenced(lease, async (tx, run) => {
      const standing = await standingRecords(tx, {
        organizationId: run.organizationId,
        recordIds: [...new Set(recordIds)],
        evidence: null,
      });
      return new Set(standing.keys());
    });
  }

  /** Count one more session the Miner went through, by how it ended. */
  static async addMined(
    params: NocturneRunLease & {
      outcome: "succeeded" | "skipped" | "failed";
    },
  ): Promise<void> {
    const table = schema.nocturneRunsTable;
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
    await fenced(params, async (tx) => {
      await tx
        .update(table)
        .set({ sessionsMined: sql`${table.sessionsMined} + 1`, ...increment })
        .where(eq(table.id, params.id));
    });
  }

  /**
   * Count one answer a provider gave the run's step, with its tokens, in one
   * write: every answer is paid for, whatever the run makes of it.
   */
  static async addCall(
    params: NocturneRunLease & { stage: NocturneRunStage; usage: TokenUsage },
  ): Promise<void> {
    await fenced(params, async (tx) => {
      await tx
        .update(schema.nocturneRunsTable)
        .set(plusCalls(params.stage, { calls: 1, usage: params.usage }))
        .where(eq(schema.nocturneRunsTable.id, params.id));
    });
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
    const table = schema.nocturneRunsTable;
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
   * `NocturneLostClaim`, and nothing kept, when the worker no longer holds
   * the run.
   *
   * A state quotes the records it read (`records`). When one of them was
   * taken back since (gone or tombstoned), the state is not kept: the run
   * loses its state and its claim, as a retraction that found the state
   * would have left it, and starts again from its records. The run's row is
   * locked first, so a retraction (which locks it before it deletes)
   * either finds this state or is seen by this check.
   */
  static async saveState(params: StateToKeep): Promise<void> {
    await keepState(params);
  }

  /**
   * Store the insights the Curator is about to read, while the run goes on:
   * as `saveOutput` stores them, which stores them again to no effect.
   */
  static async saveInsights(params: {
    lease: NocturneRunLease;
    evidence: Record<string, NocturneEvidenceVersion>;
    insights: RunOutputInsight[];
  }): Promise<void> {
    const { evidence, insights } = params;
    const refs = insights.flatMap(({ entries, quotes }) => [
      ...entries,
      ...quotes,
    ]);
    await fenced(params.lease, async (tx, { organizationId }) => {
      const standing = await standingRecords(tx, {
        organizationId,
        recordIds: [...new Set(refs.map(({ recordId }) => recordId))],
        evidence,
      });
      await storeInsights(tx, {
        organizationId,
        runId: params.lease.id,
        base: Date.now(),
        insights,
        standing,
      });
    });
  }

  /**
   * Store what one of the run's scopes decided, as `saveOutput` stores
   * decisions, with the state that says it is stored (`saveState`): both or
   * neither. An insight that went since the run stored it takes nothing.
   */
  static async saveScopeOutput(
    params: StateToKeep & {
      evidence: Record<string, NocturneEvidenceVersion>;
      decisions: NocturneRunDecision[];
    },
  ): Promise<void> {
    const { evidence, decisions } = params;
    const changes = changesOf(decisions);
    await keepState(params, async (tx, { organizationId }) => {
      const standing = await standingRecords(tx, {
        organizationId,
        recordIds: [
          ...new Set(
            changes.flatMap(({ citations }) =>
              citations.map(({ recordId }) => recordId),
            ),
          ),
        ],
        evidence,
      });
      const stored = await existingInsights(tx, [
        ...new Set(
          decisions.flatMap((decision) =>
            decision.kind === "change"
              ? decision.insightIds
              : decision.kind === "no_change"
                ? [decision.insightId]
                : [],
          ),
        ),
      ]);
      const storedInsight = (id: string) => (stored.has(id) ? [id] : []);
      await storeDecisions(tx, { runId: params.id, decisions, storedInsight });
      await storeProposals(tx, {
        organizationId,
        runId: params.id,
        base: Date.now(),
        changes,
        standing,
        storedInsight,
      });
      await storeWithdrawals(tx, {
        organizationId,
        runId: params.id,
        decisions,
      });
      await storeStanding(tx, {
        organizationId,
        runId: params.id,
        decisions,
      });
    });
  }

  /**
   * Delete the proposals the run published that nobody rated or applied, and
   * take back what it decided on earlier ones, as it starts over: it proposes
   * anew, and only a later run's proposal supersedes another. An apply that failed changed nothing: it keeps none.
   */
  static async dropUnreviewedProposals(lease: NocturneRunLease): Promise<void> {
    const proposals = schema.nocturneProposalsTable;
    const labels = schema.nocturneLabelsTable;
    const applies = schema.nocturneAppliesTable;
    await nocturneTransaction(async (tx) => {
      await holdRunTask(tx, lease.task);
      const [run] = await tx
        .select({
          organizationId: schema.nocturneRunsTable.organizationId,
          seq: schema.nocturneRunsTable.seq,
        })
        .from(schema.nocturneRunsTable)
        .where(eq(schema.nocturneRunsTable.id, lease.id));
      if (!run) throw new NocturneLostClaim();
      // A label is written under this lock, and an apply holds its proposal's
      // row: with both taken first, the delete sees every one that commits.
      await lockNocturneOrganization(tx, run.organizationId);
      await holdRun(tx, lease);
      await tx
        .select({ id: proposals.id })
        .from(proposals)
        .where(eq(proposals.runId, lease.id))
        .orderBy(proposals.id)
        .for("update");
      await tx
        .update(proposals)
        .set({ withdrawn: null })
        .where(
          and(
            eq(proposals.organizationId, run.organizationId),
            sql`${proposals.withdrawn} ->> 'runId' = ${lease.id}`,
          ),
        );
      // It was open as this run began, so no earlier run's proposal replaced it.
      await tx
        .update(proposals)
        .set({ stoodRunSeq: run.seq - 1 })
        .where(
          and(
            eq(proposals.organizationId, run.organizationId),
            eq(proposals.stoodRunSeq, run.seq),
          ),
        );
      await tx.delete(proposals).where(
        and(
          eq(proposals.runId, lease.id),
          notExists(
            tx
              .select({ id: labels.id })
              .from(labels)
              .where(
                and(
                  eq(labels.organizationId, proposals.organizationId),
                  eq(labels.targetType, "proposal"),
                  eq(labels.targetId, proposals.id),
                ),
              ),
          ),
          notExists(
            tx
              .select({ id: applies.id })
              .from(applies)
              .where(
                and(
                  eq(applies.proposalId, proposals.id),
                  ne(applies.state, "failed"),
                ),
              ),
          ),
        ),
      );
    });
  }

  /**
   * The worker still holds the run and is waiting: the run counts as moving
   * (not stale) with its state untouched.
   */
  static async touch(params: NocturneRunLease): Promise<void> {
    await fenced(params, async (tx) => {
      await tx
        .update(schema.nocturneRunsTable)
        .set({ updatedAt: new Date() })
        .where(eq(schema.nocturneRunsTable.id, params.id));
    });
  }

  /**
   * The run failed (`failedRun`). With a `claim`, only while that worker
   * still holds the run (one that lost it fails nothing); with null, only
   * while no worker does. Whether it failed the run. With `task`,
   * `NocturneLostClaim` once that claim no longer holds the run's task.
   */
  static async markFailed(params: {
    id: string;
    error: string;
    claim?: string | null;
    task?: TaskClaim;
  }): Promise<boolean> {
    const table = schema.nocturneRunsTable;
    return withDbTransaction(async (tx) => {
      await holdRunTask(tx, params.task);
      const failed = await tx
        .update(table)
        .set(failedRun(params.error))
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
   * Stop a queued or running run: it fails, and in the same transaction its
   * task runs now, to delete the run's Miner batches. The task asleep until
   * its next batch poll is woken; with none pending (it is running, or it
   * died), a new one is queued. Whether it stopped the run.
   */
  static async stop(id: string): Promise<boolean> {
    const table = schema.nocturneRunsTable;
    const tasks = schema.tasksTable;
    return withDbTransaction(async (tx) => {
      const stopped = await tx
        .update(table)
        .set(failedRun("Stopped"))
        .where(
          and(eq(table.id, id), inArray(table.status, ["queued", "running"])),
        )
        .returning({ id: table.id });
      if (stopped.length === 0) return false;
      const woken = await tx
        .update(tasks)
        .set({ scheduledFor: new Date() })
        .where(
          and(
            eq(tasks.taskType, "nocturne_run_v2"),
            eq(tasks.status, "pending"),
            sql`${tasks.payload}->>'runId' = ${id}`,
          ),
        )
        .returning({ id: tasks.id });
      if (woken.length === 0) {
        await TaskModel.create(
          {
            taskType: "nocturne_run_v2",
            payload: { runId: id },
            maxAttempts: 3,
          },
          tx,
        );
      }
      return true;
    });
  }

  /**
   * Store what the run found and mark it done, in one transaction. What was
   * stored before (`saveInsights`, `saveScopeOutput`) stays as it is: an
   * insight is stored once, and `decisions` are those not stored yet. They
   * name the run's insights by their ids.
   *
   * Only evidence that still stands is published: a record that is gone,
   * tombstoned, or whose entries changed since the run read it (its version
   * in `evidence`) is dropped from every insight, and a proposal that cites
   * one is not kept: its support, routing and body were measured with it.
   * Each proposal's citations are snapshotted. An insight's no-change is
   * cleared when its entries change and when a change is decided for it
   * (its proposal kept or not), then set by the run's no-change decisions.
   * Proposals keep the order of the changes. The records that stand are locked
   * (`FOR SHARE`) until the output is stored: a record published over
   * meanwhile waits, and then takes its changed entries out of what was
   * linked. `state` is the done run's state, of the records that stood.
   * `NocturneLostClaim`, and nothing stored, when the worker no longer holds
   * the run.
   */
  static async saveOutput(params: {
    lease: NocturneRunLease;
    organizationId: string;
    evidence: Record<string, NocturneEvidenceVersion>;
    /**
     * `existing`: an insight of an earlier run, which gets `entries` added,
     * and its `description` and `quotes` when `revised`; else a new one,
     * stored under `id` (one that went meanwhile is stored anew under it
     * too).
     */
    insights: RunOutputInsight[];
    decisions: NocturneRunDecision[];
    state: (standing: ReadonlySet<string>) => Record<string, unknown>;
    /** What the run could not do, kept on the done run for people to read. */
    notice?: string | null;
  }): Promise<void> {
    const { organizationId } = params;
    const runId = params.lease.id;
    // A millisecond apart: the read side sorts by creation time, and so
    // keeps the job's order.
    const base = Date.now();
    const changes = changesOf(params.decisions);
    await fenced(params.lease, async (tx) => {
      const runs = schema.nocturneRunsTable;

      const standing = await standingRecords(tx, {
        organizationId,
        // Every record the run read: its done state marks only what stood,
        // and a record outside its evidence never stands.
        recordIds: Object.keys(params.evidence),
        evidence: params.evidence,
      });
      const stored = await storeInsights(tx, {
        organizationId,
        runId,
        base,
        insights: params.insights,
        standing,
      });
      // A decision names insights of the run: one not stored (new, with no
      // evidence left) takes nothing.
      const storedInsight = (id: string) => {
        if (stored.has(id)) return [id];
        if (params.insights.some((insight) => insight.id === id)) return [];
        throw new Error(`The run's output names an unknown insight ${id}`);
      };
      await storeDecisions(tx, {
        runId,
        decisions: params.decisions,
        storedInsight,
      });
      await storeProposals(tx, {
        organizationId,
        runId,
        base,
        changes,
        standing,
        storedInsight,
      });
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
    });
  }
}

export default NocturneRunModel;

/**
 * What a run decided for the insights it curated: a change, the proposal
 * made from them, or why it made none for one; and which earlier run's open
 * proposal no longer helps.
 */
export type NocturneRunDecision =
  | {
      kind: "change";
      changeKind: NocturneChangeKind;
      scope: NocturneScope;
      repo: string | null;
      target: string;
      body: NocturneProposalBody;
      sessionsN: number;
      sessionsM: number;
      fingerprint: string;
      intentKey: string;
      /** Each with the record it reads: one no longer standing is dropped. */
      citations: Array<NocturneCitation & { recordId: string }>;
      insightIds: string[];
    }
  | {
      kind: "no_change";
      insightId: string;
      reason: string;
      category: NocturneSkipReason | null;
    }
  | { kind: "withdraw"; proposalId: string; reason: string }
  | { kind: "stand"; proposalId: string };

// === internal ===

type NewRun = {
  organizationId: string;
  startedByUserId: string | null;
  pipelineVersion: string;
  sessionsLimit?: number | null;
};

type EntryRef = { recordId: string; entryId: string };

type RunOutputInsight = {
  id: string;
  existing: boolean;
  what: string;
  kind: NocturneInsightKind;
  description: string;
  quotes: NocturneInsightQuote[];
  revised: boolean;
  entries: EntryRef[];
};

type Change = Extract<NocturneRunDecision, { kind: "change" }>;

function changesOf(decisions: NocturneRunDecision[]): Change[] {
  return decisions.flatMap((decision) =>
    decision.kind === "change" ? [decision] : [],
  );
}

/**
 * The run's insights, of the evidence that stands: a new one with none left
 * is not stored. An earlier one that gains an entry loses its no-change.
 * The ids of the insights stored, new or earlier.
 */
async function storeInsights(
  tx: Transaction,
  params: {
    organizationId: string;
    runId: string;
    base: number;
    insights: RunOutputInsight[];
    standing: ReadonlyMap<string, unknown>;
  },
): Promise<Set<string>> {
  const { organizationId, runId, base, standing } = params;
  const stands = <T extends EntryRef>(entries: T[]) =>
    entries.filter((entry) => standing.has(entry.recordId));
  const earlier = await existingInsights(
    tx,
    params.insights.map((insight) => insight.id),
  );
  const stored = new Set<string>();
  for (const [k, insight] of params.insights.entries()) {
    const entries = stands(insight.entries);
    // A quote is its entry's text: it stands with its record.
    const quotes = stands(insight.quotes);
    const { id } = insight;
    // An earlier run's, or this run's own stored before.
    const kept = earlier.has(id);
    if (!kept) {
      // A new insight with no evidence left is not kept.
      if (entries.length === 0) continue;
      await tx.insert(schema.nocturneInsightsTable).values({
        id,
        organizationId,
        what: insight.what,
        kind: insight.kind,
        description: insight.description,
        quotes,
        createdRunId: runId,
        updatedRunId: runId,
        createdAt: new Date(base + k),
      });
    } else if (insight.revised) {
      // Before the entries: a revise may come with no entry added.
      await tx
        .update(schema.nocturneInsightsTable)
        .set({
          description: insight.description,
          quotes,
          updatedRunId: runId,
        })
        .where(eq(schema.nocturneInsightsTable.id, id));
    }
    stored.add(id);
    if (entries.length === 0) continue;
    const added = await tx
      .insert(schema.nocturneInsightEntriesTable)
      .values(
        entries.map((entry) => ({
          ...entry,
          insightId: id,
          addedRunId: runId,
        })),
      )
      .onConflictDoNothing()
      .returning({ entryId: schema.nocturneInsightEntriesTable.entryId });
    if (kept && added.length > 0) {
      // Its no-change was decided on entries it no longer has alone.
      await tx
        .update(schema.nocturneInsightsTable)
        .set({ updatedRunId: runId, noChange: null })
        .where(eq(schema.nocturneInsightsTable.id, id));
    }
  }
  return stored;
}

/**
 * The run's decisions, which stand over the clears of `storeInsights`: a
 * change clears the no-change of each of its insights, its proposal kept or
 * not; then each no-change is set.
 */
async function storeDecisions(
  tx: Transaction,
  params: {
    runId: string;
    decisions: NocturneRunDecision[];
    storedInsight: (id: string) => string[];
  },
): Promise<void> {
  const { runId, decisions, storedInsight } = params;
  const changed = [
    ...new Set(
      decisions.flatMap((decision) =>
        decision.kind === "change"
          ? decision.insightIds.flatMap(storedInsight)
          : [],
      ),
    ),
  ];
  if (changed.length > 0) {
    await tx
      .update(schema.nocturneInsightsTable)
      .set({ noChange: null })
      .where(inArray(schema.nocturneInsightsTable.id, changed));
  }
  for (const decision of decisions) {
    if (decision.kind !== "no_change") continue;
    const { reason, category } = decision;
    for (const id of storedInsight(decision.insightId)) {
      await tx
        .update(schema.nocturneInsightsTable)
        .set({ noChange: { reason, category, runId } })
        .where(eq(schema.nocturneInsightsTable.id, id));
    }
  }
}

/**
 * A proposal for each change whose every citation stands, linked to its
 * stored insights. Each keeps the millisecond of its change's index: a
 * skipped one leaves its own unused.
 */
async function storeProposals(
  tx: Transaction,
  params: {
    organizationId: string;
    runId: string;
    base: number;
    changes: Change[];
    standing: ReadonlyMap<string, NocturnePromptHash[] | null>;
    storedInsight: (id: string) => string[];
  },
): Promise<void> {
  const { organizationId, runId, base, standing, storedInsight } = params;
  if (params.changes.length === 0) return;
  // A run that started over keeps the proposals people rated or applied: the
  // very same edit is not stored beside one.
  const table = schema.nocturneProposalsTable;
  const before = await tx
    .select({ fingerprint: table.fingerprint })
    .from(table)
    .where(eq(table.runId, runId));
  const known = new Set(before.map((row) => row.fingerprint));
  for (const [
    k,
    { kind: _, insightIds, citations, ...proposal },
  ] of params.changes.entries()) {
    if (known.has(proposal.fingerprint)) continue;
    // Each with the prompts its record holds: a retraction of them
    // finds it after the record is gone (`nocturneEvidence.retract`).
    const cited = citations.flatMap(({ recordId, ...citation }) => {
      const promptHashes = standing.get(recordId);
      return promptHashes === undefined ? [] : [{ ...citation, promptHashes }];
    });
    // Its support, routing and body were measured on every piece it
    // cites: evidence withdrawn or changed since takes it along. A later
    // run may propose it again from what stands then.
    if (cited.length === 0 || cited.length < citations.length) continue;
    const [row] = await tx
      .insert(schema.nocturneProposalsTable)
      .values({
        ...proposal,
        citations: cited,
        organizationId,
        runId,
        createdAt: new Date(base + k),
      })
      .returning({ id: schema.nocturneProposalsTable.id });
    const links = [...new Set(insightIds.flatMap(storedInsight))].map(
      (insightId) => ({ proposalId: row.id, insightId }),
    );
    if (links.length > 0) {
      await tx.insert(schema.nocturneProposalInsightsTable).values(links);
    }
  }
}

/**
 * Mark the earlier runs' proposals the scope withdrew. One a person rated or
 * applied meanwhile keeps the mark without effect: whoever reads it checks
 * that first (`supersededAmong`).
 */
async function storeWithdrawals(
  tx: Transaction,
  params: {
    organizationId: string;
    runId: string;
    decisions: NocturneRunDecision[];
  },
): Promise<void> {
  const { organizationId, runId } = params;
  const table = schema.nocturneProposalsTable;
  const withdrawn = params.decisions
    .flatMap((decision) => (decision.kind === "withdraw" ? [decision] : []))
    .sort((a, b) => a.proposalId.localeCompare(b.proposalId));
  for (const { proposalId, reason } of withdrawn) {
    await tx
      .update(table)
      .set({ withdrawn: { runId, reason } })
      .where(
        and(
          eq(table.id, proposalId),
          eq(table.organizationId, organizationId),
          ne(table.runId, runId),
        ),
      );
  }
}

/**
 * Note the run on the earlier proposals the scope found still needed, in the
 * order of their ids, as every writer of several locks them.
 */
async function storeStanding(
  tx: Transaction,
  params: {
    organizationId: string;
    runId: string;
    decisions: NocturneRunDecision[];
  },
): Promise<void> {
  const { organizationId, runId } = params;
  const table = schema.nocturneProposalsTable;
  const runs = schema.nocturneRunsTable;
  const standing = params.decisions
    .flatMap((decision) => (decision.kind === "stand" ? [decision] : []))
    .sort((a, b) => a.proposalId.localeCompare(b.proposalId));
  for (const { proposalId } of standing) {
    await tx
      .update(table)
      .set({
        stoodRunSeq: sql`(select ${runs.seq} from ${runs} where ${runs.id} = ${runId})`,
      })
      .where(
        and(
          eq(table.id, proposalId),
          eq(table.organizationId, organizationId),
          ne(table.runId, runId),
        ),
      );
  }
}

/** Answers a provider gave a step: how many, and their tokens. */
export type NocturneCalls = { calls: number; usage: TokenUsage };

type TokenUsage = { inputTokens: number; outputTokens: number };

/** `calls_done` and the stage's `stage_tokens` with `counted` added. */
function plusCalls(stage: NocturneTokenStage, { calls, usage }: NocturneCalls) {
  const table = schema.nocturneRunsTable;
  const column = table.stageTokens;
  const stageTokens = sql`jsonb_set(
    coalesce(${column}, '{}'::jsonb),
    array[${stage}::text],
    jsonb_build_object(
      'input', coalesce((${column} -> ${stage} ->> 'input')::bigint, 0) + ${usage.inputTokens},
      'output', coalesce((${column} -> ${stage} ->> 'output')::bigint, 0) + ${usage.outputTokens}
    )
  )`;
  return { stageTokens, callsDone: sql`${table.callsDone} + ${calls}` };
}

/** A run's state to save, and what the save rests on. */
type StateToKeep = NocturneRunLease & {
  state: Record<string, unknown> & { stage: NocturneRunStage };
  records: readonly string[];
  /**
   * Answers counted with this state, in the same write: a state that
   * marks answers as counted is saved with their calls or not at all.
   */
  counted?: NocturneCalls;
};

/**
 * Save the state (`NocturneRunModel.saveState`), and with it what `also`
 * writes, in one transaction.
 */
async function keepState(
  params: StateToKeep,
  also?: (tx: Transaction, run: { organizationId: string }) => Promise<void>,
): Promise<void> {
  const table = schema.nocturneRunsTable;
  const { state, counted } = params;
  const kept = await fenced(params, async (tx, run) => {
    const records = [...new Set(params.records)];
    const standing = await standingRecords(tx, {
      organizationId: run.organizationId,
      recordIds: records,
      evidence: null,
    });
    if (standing.size < records.length) {
      await tx
        .update(table)
        .set({ state: null, claimToken: null })
        .where(eq(table.id, params.id));
      return false;
    }
    await also?.(tx, run);
    await tx
      .update(table)
      .set({
        state,
        stage: state.stage,
        ...(counted ? plusCalls(state.stage, counted) : {}),
      })
      .where(eq(table.id, params.id));
    return true;
  });
  // The scrub is kept: the run starts again from its records.
  if (!kept) throw new NocturneLostClaim();
}

/**
 * `write` in one transaction (one that may write evidence), after the run's
 * task row and then its row are locked and found still the lease's (the
 * order `claim` takes them in): a worker whose task was swept, or whose
 * claim went, writes nothing to the run, even before another worker claims
 * it, and gets `NocturneLostClaim`.
 */
async function fenced<T>(
  lease: NocturneRunLease,
  write: (tx: Transaction, run: { organizationId: string }) => Promise<T>,
): Promise<T> {
  return nocturneTransaction(async (tx) => {
    await holdRunTask(tx, lease.task);
    return write(tx, await holdRun(tx, lease));
  });
}

/** Everything but the job's own state, which is the job's alone. */
function selectRuns() {
  return db
    .select(runColumns)
    .from(schema.nocturneRunsTable)
    .leftJoin(
      schema.usersTable,
      eq(schema.usersTable.id, schema.nocturneRunsTable.startedByUserId),
    );
}

const runColumns = {
  id: schema.nocturneRunsTable.id,
  seq: schema.nocturneRunsTable.seq,
  status: schema.nocturneRunsTable.status,
  pipelineVersion: schema.nocturneRunsTable.pipelineVersion,
  error: schema.nocturneRunsTable.error,
  startedByUserId: schema.nocturneRunsTable.startedByUserId,
  startedByName: schema.usersTable.name,
  startedAt: schema.nocturneRunsTable.startedAt,
  finishedAt: schema.nocturneRunsTable.finishedAt,
  updatedAt: schema.nocturneRunsTable.updatedAt,
  sessionsLimit: schema.nocturneRunsTable.sessionsLimit,
  sessions: schema.nocturneRunsTable.sessions,
  sessionsMined: schema.nocturneRunsTable.sessionsMined,
  sessionsSucceeded: schema.nocturneRunsTable.sessionsSucceeded,
  sessionsSkipped: schema.nocturneRunsTable.sessionsSkipped,
  sessionsFailed: schema.nocturneRunsTable.sessionsFailed,
  stage: schema.nocturneRunsTable.stage,
  callsDone: schema.nocturneRunsTable.callsDone,
  stageTokens: schema.nocturneRunsTable.stageTokens,
};

/**
 * Coarse stage progress from `nocturne_runs.state` without exposing raw state
 * or any private session text.
 */
function summarizeRunProgress(
  state: Record<string, unknown> | null,
): NocturneRunProgress | null {
  if (!state || typeof state !== "object") return null;
  switch (state.stage) {
    case "miner": {
      const batch = state.minerBatch;
      if (!batch || typeof batch !== "object") return null;
      const slots = Array.isArray((batch as { slots?: unknown }).slots)
        ? (
            batch as {
              slots: Array<{ status?: unknown; customIds?: unknown }>;
            }
          ).slots
        : [];
      const requestsObj = (batch as { requests?: unknown }).requests;
      const requests =
        requestsObj && typeof requestsObj === "object"
          ? (requestsObj as Record<string, { outcome?: unknown }>)
          : {};
      const activeSlots = slots.filter(
        (slot) =>
          slot?.status === "planned" ||
          slot?.status === "intent" ||
          slot?.status === "submitted",
      );
      const activeIds = new Set<string>();
      for (const slot of activeSlots) {
        if (!Array.isArray(slot.customIds)) continue;
        for (const id of slot.customIds) {
          if (typeof id === "string") activeIds.add(id);
        }
      }
      let requestsPending = 0;
      for (const id of activeIds) {
        if (requests[id]?.outcome === "pending") requestsPending += 1;
      }
      return {
        stage: "miner_batch",
        batchesTotal: slots.length,
        batchesPending: activeSlots.length,
        requestsTotal: Object.keys(requests).length,
        requestsPending,
      };
    }
    case "grouper": {
      const lanesObj = state.lanes;
      if (!lanesObj || typeof lanesObj !== "object") return null;
      const lanes = Object.values(lanesObj as Record<string, unknown>);
      const lanesDone = lanes.filter(
        (lane) => lane !== null && typeof lane === "object" && "output" in lane,
      ).length;
      return {
        stage: "grouper",
        lanesDone,
        lanesTotal: lanes.length,
      };
    }
    case "curator": {
      const insights = Array.isArray(state.insights) ? state.insights : [];
      const curator = state.curator;
      const scopes =
        curator &&
        typeof curator === "object" &&
        Array.isArray((curator as { scopes?: unknown }).scopes)
          ? (
              curator as {
                scopes: Array<{ outcome?: { kind?: unknown } | null }>;
              }
            ).scopes
          : [];
      const scopesDone = scopes.filter(
        (scope) => scope?.outcome?.kind === "done",
      ).length;
      const scopesFailed = scopes.filter(
        (scope) => scope?.outcome?.kind === "failed",
      ).length;
      return {
        stage: "curator",
        scopesDone,
        scopesTotal: scopes.length,
        scopesFailed,
        insightsTotal: insights.length,
      };
    }
    default:
      return null;
  }
}

async function insertRun(tx: Transaction, params: NewRun) {
  const table = schema.nocturneRunsTable;
  const [last] = await tx
    .select({
      seq: sql<number>`coalesce(max(${table.seq}), 0)`.mapWith(Number),
    })
    .from(table)
    .where(eq(table.organizationId, params.organizationId));
  const [run] = await tx
    .insert(table)
    .values({ ...params, seq: last.seq + 1 })
    .returning({ id: table.id, seq: table.seq });
  return run;
}

/**
 * The records among `recordIds` whose evidence still stands: there, not
 * tombstoned, and (with `evidence`) as the run read them, each with the
 * hashes of its prompts and locked `FOR SHARE` in id order until the
 * transaction ends. Without `evidence` (a checkpoint, which checks that its
 * records are there, not what they say), the entries are not read.
 */
async function standingRecords(
  tx: Transaction,
  params: {
    organizationId: string;
    recordIds: string[];
    evidence: Record<string, NocturneEvidenceVersion> | null;
  },
): Promise<Map<string, NocturnePromptHash[] | null>> {
  if (params.recordIds.length === 0) return new Map();
  const records = schema.nocturneRecordsTable;
  const where = and(
    idArrayCondition(records.id, params.recordIds),
    eq(records.organizationId, params.organizationId),
    sql`not ${nocturneWithdrawnSql({
      organizationId: records.organizationId,
      userId: records.userId,
      pieceKey: records.sessionId,
      promptHashes: records.promptHashes,
    })}`,
  );
  const { evidence } = params;
  if (evidence === null) {
    const rows = await tx.select({ id: records.id }).from(records).where(where);
    return new Map(rows.map((row) => [row.id, null]));
  }
  const rows = await tx
    .select({
      id: records.id,
      repo: records.repo,
      day: records.day,
      tasks: records.tasks,
      problems: records.problems,
      promptHashes: records.promptHashes,
    })
    .from(records)
    .where(where)
    .orderBy(asc(records.id))
    .for("share");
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
    .select({ id: schema.nocturneInsightsTable.id })
    .from(schema.nocturneInsightsTable)
    .where(inArray(schema.nocturneInsightsTable.id, ids));
  return new Set(rows.map((row) => row.id));
}

/** A failed run never resumes: its state, which quotes sessions, goes. */
function failedRun(error: string) {
  return {
    status: "failed" as const,
    error,
    finishedAt: new Date(),
    state: null,
    claimToken: null,
  };
}
