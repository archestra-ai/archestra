import { createHash } from "node:crypto";
import type {
  NocturneProblem,
  NocturneRecordFields,
  NocturneTask,
  NocturneTriage,
} from "@archestra/shared/nocturne";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import db, { schema, type Transaction } from "@/database";
import type {
  NocturneEntryIdFloor,
  NocturnePieceRef,
  NocturnePieceSnapshot,
  NocturnePromptHash,
  NocturneMinedProblem,
  NocturneMinedTask,
  NocturneStoredProblem,
  NocturneStoredTask,
  NocturneTombstoneReason,
} from "@/types/nocturne";
import type { CodingSessionMinerState } from "@/types/session-upload";
import CodingSessionModel from "./coding-session";
import { idArrayCondition } from "./id-array-condition";
import {
  type NocturneRunLease,
  nocturneTransaction,
  enableNocturneWrites,
  holdRun,
  holdRunTask,
} from "./nocturne-write";
import TaskModel from "./task";

/**
 * The one door evidence goes through: every write of a record (an upload's
 * review, a re-mine) and every removal of one (its owner's
 * delete, a privacy skip, the person's deletion) is a call here.
 *
 * - `publish` writes a piece's record, unless the piece is tombstoned or
 *   changed since the caller read it. Entry ids are never given twice in a
 *   record, and each entry keeps the hash of its content; an entry that
 *   changed or left also leaves every insight (grouping and counts), in the
 *   same transaction.
 * - `supersede` removes records a re-mine replaced (a piece that vanished
 *   from its session): no tombstone, and proposal snapshots stay as written.
 * - `retract` removes a piece for good: a tombstone, the record, the piece in
 *   every proposal snapshot (a proposal left with none is deleted with its
 *   labels) and every label, the state of every unfinished run
 *   that quotes the record, and every curator trajectory that may quote it. The tombstone keeps the hashes of the prompts
 *   withdrawn (`NocturnePromptHash`). What a tombstone withdraws is one rule
 *   (`nocturneWithdrawnSql`) that publication, every read of evidence,
 *   retraction and the run-start reconcile apply alike: a
 *   cut of the session that holds one of its prompts, or whose own prompts
 *   are unknown, is never published, and a record or snapshot piece that
 *   is one goes with it (`enforceWithdrawals`). Prompts unknown on the
 *   tombstone withdraw the whole session: every cut of it, its every
 *   snapshot piece, and every later cut.
 * - `clean` deletes all runs, and on demand every record, of the organization
 *   to start over: no tombstone, so the next run mines the sessions again.
 *
 * A piece is always named with its person (`NocturnePieceRef`): two people
 * may name a session alike.
 *
 * A run's write here (the Miner's outcome of a piece) carries the worker's
 * `lease`: the run's task and claim are checked in the same transaction,
 * and a worker that lost them changes nothing (`NocturneLostClaim`). Each
 * writes the session's miner state with it, so neither outlives the other.
 *
 * Lock order: a run's task row (a run's write only), then the advisory lock
 * of the piece's session (every cut of one session takes the same,
 * `nocturneSessionClassSql`), then the
 * organization's run lock (`lockNocturneOrganization`, which a new run takes
 * too: none starts between a retraction's scan of the runs and its commit),
 * then the organization's unfinished runs, then records in id order. A
 * run's own writes (`NocturneRunModel.saveState`, `saveOutput`) lock its row
 * before they read or link records, so a retraction and a run's write never
 * wait on each other in a circle, and a run saves nothing a retraction took
 * meanwhile.
 *
 * Session ids. The Miner cuts an upload `S` at its compactions into pieces
 * `S`, `S-c1`, `S-c2`, ... (`nocturne_core` `Session::pieces`). Two rules
 * read them, both here:
 * - A piece of the upload `S` (`nocturnePieceOfSessionSql`): `S`, or `S-c`
 *   and digits, unless that is an upload of the person's own: a raw
 *   `build-c1` is a session, not a cut of `build`.
 * - A piece's session (`nocturneSessionClassSql`): its key with every trailing
 *   `-c<digits>` stripped, which every cut of one upload shares. An upload
 *   whose own id ends so shares it with another: they wait on each other's
 *   locks, and a retraction whose prompts are unknown takes both.
 */
export const nocturneEvidence = {
  /**
   * Enforce the organization's tombstones (`enforceWithdrawals`) before a run
   * reads its evidence. Idempotent: a second call changes nothing.
   */
  async reconcile(
    organizationId: string,
  ): Promise<{ records: number; snapshots: number }> {
    return nocturneTransaction(async (tx) => {
      await lockNocturneOrganization(tx, organizationId);
      await lockUnfinishedRuns(tx, sql`organization_id = ${organizationId}`);
      return enforceWithdrawals(tx, { organizationId });
    });
  },

  /**
   * The piece as it stands, for a step that publishes over it later: with
   * the hashes of its prompts, also tombstoned when it holds a withdrawn
   * prompt or its session has a tombstone whose prompts are unknown.
   */
  async read(params: {
    piece: NocturnePiece;
    promptHashes: NocturnePromptHash[] | null;
  }): Promise<NocturnePieceRead> {
    const [tombstoned, record] = await Promise.all([
      isTombstoned(db, params),
      findRecord(db, params.piece),
    ]);
    return {
      tombstoned,
      version: evidenceVersionOf(record),
      idFloor: record?.entryIdFloor ?? null,
      hasFindings:
        record !== null &&
        (record.tasks.length > 0 || record.problems.length > 0),
    };
  },

  /** Write the piece's record, only while the piece still is as it was read. */
  async publish(params: {
    piece: NocturnePiece;
    version: NocturneEvidenceVersion;
    record: NocturnePublishedRecord;
    lease?: NocturneRunLease;
    /** Saved with the record; not when the record is refused. */
    minerState?: NocturneMinerStateWrite;
  }): Promise<NocturnePublishOutcome> {
    const { piece, record, lease } = params;
    return nocturneTransaction(async (tx) => {
      await holdRunTask(tx, lease?.task);
      await lockKey(tx, sessionLockKey(piece));
      if (lease) await holdRun(tx, lease);
      const { promptHashes } = record;
      if (await isTombstoned(tx, { piece, promptHashes })) return "tombstoned";
      const before = await findRecord(tx, piece);
      if (params.version !== evidenceVersionOf(before)) return "stale";
      // Past every id the record ever gave, which links may still name.
      const floor = { ...(before?.entryIdFloor ?? { t: 0, p: 0 }) };
      const tasks = assignIds({
        kind: "t",
        before: before?.tasks ?? [],
        after: record.tasks,
        hash: taskHash,
        floor,
      });
      const problems = assignIds({
        kind: "p",
        before: before?.problems ?? [],
        after: record.problems,
        hash: problemHash,
        floor,
      });
      const table = schema.nocturneRecordsTable;
      const fields = {
        repo: record.repo,
        project: record.project,
        day: record.day,
        title: record.title,
        promptsReviewed: record.promptsReviewed,
        minerVersion: record.minerVersion,
        tasks: tasks.entries,
        problems: problems.entries,
        entryIdFloor: floor,
        promptHashes,
        friction: record.friction,
        // A review without triage clears the last one's: it no longer describes the record.
        triage: record.triage ?? null,
      };
      await tx
        .insert(table)
        .values({
          ...fields,
          organizationId: piece.organizationId,
          userId: piece.userId,
          sessionId: piece.pieceKey,
        })
        .onConflictDoUpdate({
          target: [table.organizationId, table.userId, table.sessionId],
          set: { ...fields, updatedAt: new Date() },
        });
      await saveMinerState(tx, params.minerState);
      if (!before) return "created";
      await leaveInsights(tx, before.id, [...tasks.kept, ...problems.kept]);
      return "updated";
    });
  },

  /**
   * Save the session's miner state alone, while the worker holds the run:
   * what a piece's review learned before it publishes anything (its triage).
   */
  async saveMinerState(params: {
    piece: NocturnePiece;
    minerState: NocturneMinerStateWrite;
    lease: NocturneRunLease;
  }): Promise<void> {
    await nocturneTransaction(async (tx) => {
      await holdRunTask(tx, params.lease.task);
      await lockKey(tx, sessionLockKey(params.piece));
      await holdRun(tx, params.lease);
      await saveMinerState(tx, params.minerState);
    });
  },

  /**
   * Remove the records a re-mine replaced; they leave no tombstone. With
   * `minerState`, the session's miner state that no longer names them is
   * saved in the same transaction: a stop never leaves one without the other.
   */
  async supersede(params: {
    pieces: NocturnePiece[];
    minerState?: NocturneMinerStateWrite;
    lease?: NocturneRunLease;
  }): Promise<void> {
    const { lease } = params;
    const sessions = [...new Set(params.pieces.map(sessionLockKey))].sort();
    await nocturneTransaction(async (tx) => {
      await holdRunTask(tx, lease?.task);
      for (const key of sessions) await lockKey(tx, key);
      if (lease) await holdRun(tx, lease);
      await saveMinerState(tx, params.minerState);
      const ids: string[] = [];
      for (const piece of params.pieces) {
        const record = await findRecord(tx, piece);
        if (record) ids.push(record.id);
      }
      if (ids.length === 0) return;
      await lockRecords(tx, ids);
      await deleteRecords(tx, ids, { superseded: true });
    });
  },

  /**
   * The pieces of the session that have a record but are not among `keep`:
   * its pieces now, after a re-upload cut it at other compactions.
   */
  async vanishedPieces(params: {
    organizationId: string;
    userId: string;
    sessionId: string;
    keep: string[];
  }): Promise<NocturnePiece[]> {
    const table = schema.nocturneRecordsTable;
    const rows = await db
      .select({ pieceKey: table.sessionId })
      .from(table)
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.userId, params.userId),
          nocturnePieceOfSessionSql({
            pieceKey: table.sessionId,
            sessionId: sql`${params.sessionId}::text`,
            organizationId: table.organizationId,
            userId: table.userId,
          }),
          sql`not (${table.sessionId} = any(${sql.param(params.keep)}::text[]))`,
        ),
      );
    return rows.map(({ pieceKey }) => ({
      organizationId: params.organizationId,
      userId: params.userId,
      pieceKey,
    }));
  },

  /**
   * `retractNocturneUser` in a transaction of its own: before an account
   * deletion that cannot share one starts, so a failure stops it whole.
   */
  async retractUser(userId: string): Promise<void> {
    await nocturneTransaction((tx) => retractNocturneUser(tx, userId));
  },

  /**
   * Take the piece back for good; idempotent. The prompts it withdraws are
   * those its record, the caller (`promptHashes`, of the piece as the caller
   * has it; absent when it does not know them) and an earlier tombstone of
   * the piece know of (`withdrawnOf`). Then the person's session is brought
   * in line with its tombstones (`enforceWithdrawals`): every other cut that
   * may hold one of them goes too, each record with a tombstone naming only
   * those, and each snapshot piece in proposals and labels. With a
   * `version` (the Miner's, from its read), only while the piece still is as
   * it was read: else `stale`, and nothing changes.
   */
  async retract(params: {
    organizationId: string;
    userId: string;
    pieceKey: string;
    reason: NocturneTombstoneReason;
    promptHashes?: NocturnePromptHash[];
    version?: NocturneEvidenceVersion;
    lease?: NocturneRunLease;
    /** Saved with the retraction; not when it is `stale`. */
    minerState?: NocturneMinerStateWrite;
  }): Promise<"retracted" | "stale"> {
    const { reason, promptHashes, version, lease, minerState, ...piece } =
      params;
    return nocturneTransaction(async (tx) => {
      await holdRunTask(tx, lease?.task);
      await lockKey(tx, sessionLockKey(piece));
      await lockNocturneOrganization(tx, piece.organizationId);
      await lockUnfinishedRuns(
        tx,
        sql`organization_id = ${piece.organizationId}`,
      );
      if (lease) await holdRun(tx, lease);
      const record = await findRecord(tx, piece);
      if (version !== undefined && version !== evidenceVersionOf(record)) {
        return "stale";
      }
      const withdrawn = withdrawnOf({
        record,
        given: promptHashes,
        tombstone: await findTombstone(tx, piece),
      });
      await tombstone(tx, { piece, reason, withdrawn });
      await enforceWithdrawals(tx, {
        organizationId: piece.organizationId,
        userId: piece.userId,
        sessionClass: sessionClassOf(piece.pieceKey),
      });
      await saveMinerState(tx, minerState);
      return "retracted";
    });
  },

  /**
   * Delete all the organization's runs with their insights, proposals and
   * labels and, with `records`, every record, whose sessions the Miner then
   * reviews from scratch. What people took back stays so: the tombstones and
   * the Miner's privacy skips are kept. Nothing changes while a run is queued
   * or running; none starts before this commits.
   */
  async clean(params: {
    organizationId: string;
    records: boolean;
  }): Promise<"cleaned" | "run_in_progress"> {
    const { organizationId } = params;
    const runs = schema.nocturneRunsTable;
    const insights = schema.nocturneInsightsTable;
    const labels = schema.nocturneLabelsTable;
    const batches = schema.nocturneMinerBatchesTable;
    const records = schema.nocturneRecordsTable;
    return nocturneTransaction(async (tx) => {
      // Lock tasks before the organization, as a worker starting a run
      // does. A delayed first upload must not repopulate a cleaned org.
      const tasks = schema.tasksTable;
      const onboarding = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            eq(tasks.taskType, "nocturne_onboarding"),
            inArray(tasks.status, ["pending", "processing"]),
            sql`${tasks.payload}->>'organizationId' = ${organizationId}`,
          ),
        )
        .orderBy(tasks.id)
        .for("update");
      await lockNocturneOrganization(tx, organizationId);
      const active = await tx.$count(
        runs,
        and(
          eq(runs.organizationId, organizationId),
          inArray(runs.status, ["queued", "running"]),
        ),
      );
      if (active > 0) return "run_in_progress";
      if (onboarding.length > 0) {
        await tx.delete(tasks).where(
          idArrayCondition(
            tasks.id,
            onboarding.map(({ id }) => id),
          ),
        );
      }
      // Proposals, with their applies, and trajectories cascade.
      await tx.delete(runs).where(eq(runs.organizationId, organizationId));
      await tx
        .delete(insights)
        .where(eq(insights.organizationId, organizationId));
      await tx.delete(labels).where(eq(labels.organizationId, organizationId));
      // Batches still at OpenRouter: the runs' own tasks no longer can.
      if (
        (await tx.$count(batches, eq(batches.organizationId, organizationId))) >
        0
      ) {
        await TaskModel.create(
          {
            taskType: "nocturne_run_v2",
            payload: { organizationId },
            maxAttempts: 3,
          },
          tx,
        );
      }
      if (params.records) {
        // First: a record taken back by another cut's tombstone leaves its
        // own, as nothing would tell once it is gone.
        await enforceWithdrawals(tx, { organizationId });
        const rows = await tx
          .select({ id: records.id })
          .from(records)
          .where(eq(records.organizationId, organizationId));
        const ids = rows.map(({ id }) => id);
        await lockRecords(tx, ids);
        await deleteRecords(tx, ids, { superseded: false });
        // In the same transaction: a state whose record is gone reads as
        // up to date, and its session would never be mined again.
        await CodingSessionModel.resetMinerStates(tx, organizationId);
      }
      return "cleaned";
    });
  },
};

/** A session's miner state, written in the transaction of the evidence it names. */
type NocturneMinerStateWrite = {
  codingSessionId: string;
  state: CodingSessionMinerState;
};

async function saveMinerState(
  tx: Transaction,
  write: NocturneMinerStateWrite | undefined,
): Promise<void> {
  if (!write) return;
  await CodingSessionModel.saveMinerState(
    { id: write.codingSessionId, minerState: write.state },
    tx,
  );
}

/**
 * Take back everything of the person before their user row is deleted, on
 * the caller's executor (the deletion's transaction): their records, their
 * pieces in every proposal snapshot and label, the unfinished
 * runs that quote them, and every curator trajectory that may quote them. Tombstones need no help: they cascade with the user.
 */
export async function retractNocturneUser(
  executor: Transaction,
  userId: string,
): Promise<void> {
  await enableNocturneWrites(executor);
  // In one order, so two deletions lock their organizations without a cycle.
  const organizations = await executor
    .selectDistinct({ id: schema.nocturneRecordsTable.organizationId })
    .from(schema.nocturneRecordsTable)
    .where(eq(schema.nocturneRecordsTable.userId, userId))
    .orderBy(schema.nocturneRecordsTable.organizationId);
  const organizationIds = organizations.map(({ id }) => id);
  for (const id of organizationIds) {
    await lockNocturneOrganization(executor, id);
  }
  await lockUnfinishedRuns(
    executor,
    sql`organization_id in (
      select r.organization_id from dreamer_records r where r.user_id = ${userId})`,
  );
  const records = await executor
    .select({ id: schema.nocturneRecordsTable.id })
    .from(schema.nocturneRecordsTable)
    .where(eq(schema.nocturneRecordsTable.userId, userId));
  const recordIds = records.map(({ id }) => id);
  if (recordIds.length > 0) {
    await lockRecords(executor, recordIds);
    await deleteRecords(executor, recordIds, { superseded: false });
    await scrubRuns(executor, { recordIds, organizationIds });
  }
  // Every organization: a snapshot piece outlives its record.
  for (const from of ["proposals", "labels"] as const) {
    await stripPieces(executor, {
      from,
      where: sql`true`,
      userId,
      cites: () => sql`true`,
    });
  }
  await purgeTrajectories(executor, {
    where: sql`true`,
    userId,
    cites: () => sql`true`,
  });
}

/**
 * Whether a tombstone of the person withdraws the piece, by the one rule
 * every reader and remover of evidence applies (`dreamer_withdraws`, which
 * the migration that added the tombstones defines): of the same session, a
 * tombstone whose prompts are unknown withdraws every cut, and one whose
 * prompts are known each cut that may hold one of them (its own are
 * unknown, or the two share one). Its own key withdraws a piece when the
 * piece itself was taken back (`direct`: its prompts may hash apart once a
 * reader cuts the session anew), or the prompts of one of the two are not
 * known: a cut the Miner reviewed anew is compared by its prompts, so a
 * sibling's withdrawal that took its record before its prompts were known
 * does not keep it out for good.
 * `promptHashes` is a `text[]` expression, null when unknown.
 */
export function nocturneWithdrawnSql(piece: {
  organizationId: SQL | AnyPgColumn;
  userId: SQL | AnyPgColumn;
  pieceKey: SQL | AnyPgColumn;
  promptHashes: SQL | AnyPgColumn;
}): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from dreamer_tombstones dwt
    where dwt.organization_id = ${piece.organizationId}
      and dwt.user_id = ${piece.userId}
      and dreamer_withdraws(dwt.piece_key, dwt.prompt_hashes, dwt.direct, ${piece.pieceKey}, ${piece.promptHashes}))`;
}

/**
 * The prompt hashes a snapshot piece keeps (a jsonb expression), as the
 * `text[]` `nocturneWithdrawnSql` reads; null when it keeps none (unknown).
 */
function nocturneSnapshotHashesSql(hashes: SQL): SQL {
  return sql`(case when jsonb_typeof(${hashes}) = 'array'
    then array(select jsonb_array_elements_text(${hashes})) end)`;
}

/** Whether a tombstone withdraws the snapshot piece `element` (a jsonb expression). */
export function nocturneSnapshotWithdrawnSql(
  organizationId: SQL,
  element: SQL,
): SQL<boolean> {
  return nocturneWithdrawnSql({
    organizationId,
    userId: sql`${element} ->> 'userId'`,
    pieceKey: sql`${element} ->> 'pieceKey'`,
    promptHashes: nocturneSnapshotHashesSql(sql`${element} -> 'promptHashes'`),
  });
}

/**
 * The pieces of the rows `from` (a `from ... where` clause) reaches, by their
 * `userId` and `pieceKey` expressions: a sorted jsonb array of
 * `NocturnePieceRef`s, `[]` for none. With `promptHashes` and
 * `intentPrompts` (jsonb expressions, alike for every row of a piece), a
 * snapshot's `NocturnePieceSnapshot`s.
 */
export function pieceRefsOf(params: {
  userId: SQL;
  pieceKey: SQL;
  promptHashes?: SQL;
  intentPrompts?: SQL;
  from: SQL;
}): SQL<NocturnePieceSnapshot[]> {
  const fields = [
    sql`'userId', ${params.userId}, 'pieceKey', ${params.pieceKey}`,
    ...(params.promptHashes === undefined
      ? []
      : [sql`'promptHashes', ${params.promptHashes}`]),
    ...(params.intentPrompts === undefined
      ? []
      : [sql`'intentPrompts', ${params.intentPrompts}`]),
  ];
  const piece = sql`jsonb_build_object(${sql.join(fields, sql`, `)})`;
  return sql<NocturnePieceSnapshot[]>`coalesce((
    select jsonb_agg(d.piece order by d.piece)
    from (
      select distinct ${piece} as piece
      ${params.from}
    ) d
  ), '[]'::jsonb)`;
}

/**
 * Whether the person's piece `pieceKey` is a piece of their upload
 * `sessionId` (see "Session ids" at `nocturneEvidence`).
 */
export function nocturnePieceOfSessionSql(params: {
  pieceKey: SQL | AnyPgColumn;
  sessionId: SQL | AnyPgColumn;
  organizationId: SQL | AnyPgColumn;
  userId: SQL | AnyPgColumn;
}): SQL<boolean> {
  const { pieceKey, sessionId } = params;
  return sql<boolean>`(${pieceKey} = ${sessionId} or (
    left(${pieceKey}, length(${sessionId}) + 2) = ${sessionId} || '-c'
    and substr(${pieceKey}, length(${sessionId}) + 3) ~ '^[0-9]+$'
    and not exists (
      select 1 from ${schema.codingSessionsTable} pos
      where pos.organization_id = ${params.organizationId}
        and pos.user_id = ${params.userId}
        and pos.session_id = ${pieceKey})))`;
}

/**
 * The organization's lock on starting runs: a retraction holds it from its
 * scan of the unfinished runs to its commit, so no run starts in between
 * and reads what it takes.
 */
export async function lockNocturneOrganization(
  tx: Transaction,
  organizationId: string,
): Promise<void> {
  await lockKey(tx, `dreamer_runs:${organizationId}`);
}

/** A person's piece in an organization: a record's `sessionId` (a session, or `<session>-c1`, ...). */
export type NocturnePiece = NocturnePieceRef & { organizationId: string };

/**
 * The SHA-256 of a prompt's session, its place among the session's prompts
 * and its text.
 */
export function nocturnePromptHash(params: {
  sessionId: string;
  position: number;
  text: string;
}): NocturnePromptHash {
  return sha256(
    JSON.stringify([params.sessionId, params.position, params.text]),
  ) as NocturnePromptHash;
}

/**
 * A piece's name in a run and in the core: one per person and piece, and it
 * says neither, as the Curator's agent reads it.
 */
export type NocturnePieceId = string & { readonly __brand: "NocturnePieceId" };

export function nocturnePieceId(piece: NocturnePieceRef): NocturnePieceId {
  return sha256(JSON.stringify([piece.userId, piece.pieceKey])).slice(
    0,
    16,
  ) as NocturnePieceId;
}

/**
 * The evidence of a piece as a step read it: its record and the content of
 * each entry, or that it has none. An identical resend keeps it.
 */
export type NocturneEvidenceVersion = string & {
  readonly __brand: "NocturneEvidenceVersion";
};

export type NocturnePieceRead = {
  tombstoned: boolean;
  version: NocturneEvidenceVersion;
  /** The record's next free entry numbers; null without a record. */
  idFloor: NocturneEntryIdFloor | null;
  /** The stored record has a task or a problem, whoever wrote it. */
  hasFindings: boolean;
};

type NocturnePublishOutcome =
  | "created"
  | "updated"
  /** The piece is retracted: never evidence again. */
  | "tombstoned"
  /** The piece changed since the caller read it: nothing was written. */
  | "stale";

export type NocturnePublishedRecord = Omit<
  NocturneRecordFields,
  "sessionId" | "tasks" | "problems"
> & {
  tasks: NocturneMinedTask[];
  problems: NocturneMinedProblem[];
  friction: number;
  /** Of each prompt the Miner reviewed. */
  promptHashes: NocturnePromptHash[];
  /** The pre-Miner triage of the review, when one ran. */
  triage?: NocturneTriage | null;
};

/**
 * The version of a record's evidence, or of its absence: its entries, the
 * prompts they come from (which intent similarity reads), and where and when
 * they happened, which support and citations read. Entry ids follow the text
 * alone, so a resend that only drops prompts keeps them but not this version.
 */
export function evidenceVersionOf(
  record: {
    id: string;
    repo: string | null;
    day: string;
    tasks: NocturneStoredTask[];
    problems: NocturneStoredProblem[];
  } | null,
): NocturneEvidenceVersion {
  if (!record) return "absent" as NocturneEvidenceVersion;
  const prompts = (entry: { promptHashes?: NocturnePromptHash[] }) =>
    [...new Set(entry.promptHashes ?? [])].sort().join(",");
  const entries = [
    ...record.tasks.map(
      (task) => `${task.id}=${taskHash(task)}@${prompts(task)}`,
    ),
    ...record.problems.map(
      (problem) => `${problem.id}=${problemHash(problem)}@${prompts(problem)}`,
    ),
  ].sort();
  return `${record.id}:${sha256(JSON.stringify([record.repo, record.day, entries]))}` as NocturneEvidenceVersion;
}

// === internal ===

type Executor = Transaction | typeof db;

type StoredRecord = {
  id: string;
  repo: string | null;
  day: string;
  tasks: NocturneStoredTask[];
  problems: NocturneStoredProblem[];
  entryIdFloor: NocturneEntryIdFloor;
  promptHashes: NocturnePromptHash[];
};

async function lockKey(tx: Transaction, key: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`,
  );
}

/**
 * Writers of every cut of one session take turns, so a check and its write
 * see the same session, however each cuts it.
 */
function sessionLockKey(piece: NocturnePiece): string {
  return `nocturne_session:${JSON.stringify([piece.organizationId, piece.userId, sessionClassOf(piece.pieceKey)])}`;
}

/**
 * The session of a piece key, as SQL: the key with every trailing
 * `-c<digits>` stripped (see "Session ids" at `nocturneEvidence`). Written
 * out, not bound, so it matches the indexes on it.
 */
function nocturneSessionClassSql(pieceKey: SQL | AnyPgColumn): SQL {
  return sql`regexp_replace(${pieceKey}, '(-c[0-9]+)+$', '')`;
}

/** `nocturneSessionClassSql`, in TypeScript. */
function sessionClassOf(pieceKey: string): string {
  return pieceKey.replace(/(-c[0-9]+)+$/, "");
}

/**
 * What a retraction withdraws: the hashes of the prompts, or `unknown`,
 * which withdraws the whole session.
 */
type Withdrawn =
  | { kind: "known"; hashes: NocturnePromptHash[] }
  | { kind: "unknown" };

/**
 * The prompts a retraction of the piece withdraws: those the caller gives,
 * its record holds and an earlier tombstone named. With neither a record nor
 * hashes given, unknown when no tombstone named any: a retraction repeated
 * after the record went keeps what the first withdrew.
 */
function withdrawnOf(params: {
  record: StoredRecord | null;
  given: NocturnePromptHash[] | undefined;
  tombstone: { promptHashes: NocturnePromptHash[] | null } | null;
}): Withdrawn {
  const { record, given, tombstone } = params;
  const known = (...sets: Array<NocturnePromptHash[] | null | undefined>) => ({
    kind: "known" as const,
    hashes: [...new Set(sets.flatMap((set) => set ?? []))],
  });
  if (given !== undefined || record) {
    return known(given, record?.promptHashes, tombstone?.promptHashes);
  }
  return tombstone?.promptHashes
    ? known(tombstone.promptHashes)
    : { kind: "unknown" };
}

/**
 * Tombstone the piece itself (`direct`), withdrawing `withdrawn`. A
 * tombstone keeps every prompt it ever withdrew, and one whose prompts were
 * unknown stays so.
 */
async function tombstone(
  tx: Transaction,
  params: {
    piece: NocturnePiece;
    reason: NocturneTombstoneReason;
    withdrawn: Withdrawn;
  },
): Promise<void> {
  const tombstones = schema.nocturneTombstonesTable;
  const { withdrawn } = params;
  await tx
    .insert(tombstones)
    .values({
      ...params.piece,
      reason: params.reason,
      promptHashes:
        withdrawn.kind === "known"
          ? [...new Set(withdrawn.hashes)].sort()
          : null,
      direct: true,
    })
    .onConflictDoUpdate({
      target: [
        tombstones.organizationId,
        tombstones.userId,
        tombstones.pieceKey,
      ],
      set: {
        promptHashes: sql`case
          when ${tombstones.promptHashes} is null or excluded.prompt_hashes is null then null
          else array(
            select distinct h from unnest(${tombstones.promptHashes} || excluded.prompt_hashes) h
            order by h)
        end`,
        direct: true,
      },
    });
}

/** The records locked for update, in id order (see the lock order above). */
async function lockRecords(executor: Executor, ids: string[]): Promise<void> {
  await executor
    .select({ id: schema.nocturneRecordsTable.id })
    .from(schema.nocturneRecordsTable)
    .where(idArrayCondition(schema.nocturneRecordsTable.id, ids))
    .orderBy(schema.nocturneRecordsTable.id)
    .for("update");
}

async function findTombstone(
  tx: Transaction,
  piece: NocturnePiece,
): Promise<{ promptHashes: NocturnePromptHash[] | null } | null> {
  const table = schema.nocturneTombstonesTable;
  const [row] = await tx
    .select({ promptHashes: table.promptHashes })
    .from(table)
    .where(
      and(
        eq(table.organizationId, piece.organizationId),
        eq(table.userId, piece.userId),
        eq(table.pieceKey, piece.pieceKey),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * The organization's unfinished runs, locked before a retraction deletes
 * records (see the lock order of `nocturneEvidence`).
 */
async function lockUnfinishedRuns(
  executor: Executor,
  organizations: SQL,
): Promise<void> {
  await executor.execute(sql`
    select id from dreamer_runs
    where status in ('queued', 'running') and ${organizations}
    order by id
    for update`);
}

/**
 * A tombstone withdraws the piece, were it published with `promptHashes`
 * (null: unknown) (`nocturneWithdrawnSql`).
 */
async function isTombstoned(
  executor: Executor,
  params: { piece: NocturnePiece; promptHashes: NocturnePromptHash[] | null },
): Promise<boolean> {
  const { piece, promptHashes } = params;
  const rows = await executor.execute(
    sql`select ${nocturneWithdrawnSql({
      organizationId: sql`${piece.organizationId}::text`,
      userId: sql`${piece.userId}::text`,
      pieceKey: sql`${piece.pieceKey}::text`,
      promptHashes:
        promptHashes === null
          ? sql`null::text[]`
          : sql`${sql.param(promptHashes)}::text[]`,
    })} as withdrawn`,
  );
  return (rows.rows[0] as { withdrawn: boolean }).withdrawn;
}

async function findRecord(
  executor: Executor,
  piece: NocturnePiece,
): Promise<StoredRecord | null> {
  const table = schema.nocturneRecordsTable;
  const [row] = await executor
    .select({
      id: table.id,
      repo: table.repo,
      day: table.day,
      tasks: table.tasks,
      problems: table.problems,
      entryIdFloor: table.entryIdFloor,
      promptHashes: table.promptHashes,
    })
    .from(table)
    .where(
      and(
        eq(table.organizationId, piece.organizationId),
        eq(table.userId, piece.userId),
        eq(table.sessionId, piece.pieceKey),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * The entries with their ids for the record: an entry whose content the
 * record already has keeps that entry's id; one with an id never given in
 * the record keeps its own; the rest get new numbers. `floor` moves past
 * every id given. `kept` are the ids whose content did not change.
 */
function assignIds<E extends { id: string }>(params: {
  kind: "t" | "p";
  before: E[];
  after: E[];
  hash: (entry: E) => string;
  floor: NocturneEntryIdFloor;
}): { entries: Array<E & { contentHash: string }>; kept: string[] } {
  const { kind, floor } = params;
  const byHash = new Map<string, string[]>();
  for (const entry of params.before) {
    const hash = params.hash(entry);
    byHash.set(hash, [...(byHash.get(hash) ?? []), entry.id]);
  }
  const ids: Array<string | null> = [];
  const kept: string[] = [];
  const taken = new Set<string>();
  for (const entry of params.after) {
    const same = byHash.get(params.hash(entry))?.shift();
    if (same !== undefined) {
      kept.push(same);
      taken.add(same);
    }
    ids.push(same ?? null);
  }
  params.after.forEach((entry, k) => {
    if (ids[k] !== null) return;
    const parsed = parseEntryId(entry.id);
    if (
      parsed?.kind === kind &&
      parsed.n >= floor[kind] &&
      !taken.has(entry.id)
    ) {
      ids[k] = entry.id;
      taken.add(entry.id);
    }
  });
  let next = floor[kind];
  for (const id of taken) {
    next = Math.max(next, (parseEntryId(id)?.n ?? -1) + 1);
  }
  const entries = params.after.map((entry, k) => {
    let id = ids[k];
    if (id === null) {
      id = `${kind}${next}`;
      next += 1;
    }
    return { ...entry, id, contentHash: params.hash(entry) };
  });
  floor[kind] = next;
  return { entries, kept };
}

function parseEntryId(id: string): { kind: "t" | "p"; n: number } | null {
  const match = /^([tp])(\d+)$/.exec(id);
  if (!match) return null;
  return { kind: match[1] as "t" | "p", n: Number(match[2]) };
}

function taskHash(task: NocturneTask): string {
  return sha256(
    JSON.stringify(["task", task.did, task.skill ?? null, task.steps ?? ""]),
  );
}

function problemHash(problem: NocturneProblem): string {
  return sha256(
    JSON.stringify([
      "problem",
      problem.what,
      problem.quote ?? null,
      problem.skill ?? null,
      problem.needed ?? null,
    ]),
  );
}

/** SHA-256 of the text, lowercase hex. */
function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * The record's entries other than `kept` (changed or gone) leave every
 * insight; an insight left with none is deleted. Its label stays: it carries
 * its pieces to the insight they are grouped into next.
 */
async function leaveInsights(
  tx: Transaction,
  recordId: string,
  kept: string[],
): Promise<void> {
  const entries = schema.nocturneInsightEntriesTable;
  const left = await tx
    .delete(entries)
    .where(
      and(
        eq(entries.recordId, recordId),
        kept.length === 0
          ? undefined
          : sql`not (${entries.entryId} = any(${sql.param(kept)}::text[]))`,
      ),
    )
    .returning({ insightId: entries.insightId });
  await deleteEmptyInsights(tx, [...new Set(left.map((row) => row.insightId))]);
}

/**
 * Delete the records; their links cascade. An insight left with no entry is
 * deleted, and, unless the records were superseded, so is its label.
 */
async function deleteRecords(
  executor: Transaction,
  recordIds: string[],
  params: { superseded: boolean },
): Promise<void> {
  const insightEntries = schema.nocturneInsightEntriesTable;
  const insightIds = (
    await executor
      .selectDistinct({ id: insightEntries.insightId })
      .from(insightEntries)
      .where(idArrayCondition(insightEntries.recordId, recordIds))
  ).map((row) => row.id);
  // Accounted for: a withdrawal tombstoned them already, with what it takes
  // of each; a re-mine or the person's deletion leaves no tombstone.
  await executor.execute(
    sql`select set_config('dreamer.accounted', 'on', true)`,
  );
  await executor
    .delete(schema.nocturneRecordsTable)
    .where(idArrayCondition(schema.nocturneRecordsTable.id, recordIds));
  await executor.execute(
    sql`select set_config('dreamer.accounted', 'off', true)`,
  );
  const gone = await deleteEmptyInsights(executor, insightIds);
  if (!params.superseded) await deleteLabels(executor, "insight", gone);
}

/**
 * After entries left the insights: one left with none is deleted, and the
 * others keep only the quotes of entries they still have (a quote is its
 * entry's text, which goes with it). Their no-change went with the entries
 * (`dreamer_insight_entries_clear_no_change`).
 */
async function deleteEmptyInsights(
  executor: Executor,
  insightIds: string[],
): Promise<string[]> {
  if (insightIds.length === 0) return [];
  const insights = schema.nocturneInsightsTable;
  await executor.execute(sql`
    update dreamer_insights i set quotes = coalesce((
      select jsonb_agg(q.value order by q.ordinality)
      from jsonb_array_elements(i.quotes) with ordinality q
      where exists (
        select 1 from dreamer_insight_entries e
        where e.insight_id = i.id
          and e.record_id::text = q.value->>'recordId'
          and e.entry_id = q.value->>'entryId'
      )
    ), '[]'::jsonb)
    where i.id = any(${sql.param(insightIds)}::uuid[])
      and i.quotes <> '[]'::jsonb`);
  const gone = await executor
    .delete(insights)
    .where(
      and(
        idArrayCondition(insights.id, insightIds),
        sql`not exists (select 1 from ${schema.nocturneInsightEntriesTable} e where e.insight_id = ${insights.id})`,
      ),
    )
    .returning({ id: insights.id });
  return gone.map((row) => row.id);
}

async function deleteLabels(
  executor: Executor,
  targetType: "insight" | "proposal",
  targetIds: string[],
): Promise<void> {
  if (targetIds.length === 0) return;
  const labels = schema.nocturneLabelsTable;
  await executor
    .delete(labels)
    .where(
      and(
        eq(labels.targetType, targetType),
        idArrayCondition(labels.targetId, targetIds),
      ),
    );
}

/**
 * Drop the pieces that `cites` keeps (of a snapshot element; with `userId`,
 * only that person's) from the citations of the proposals, or the pieces of
 * the labels, that `where` keeps (as `x`). Only a row that holds one is
 * written. A proposal left with none is deleted with its labels; a label
 * left with none carries nothing and is deleted. Returns how many rows it
 * changed.
 */
async function stripPieces(
  executor: Executor,
  params: {
    from: "proposals" | "labels";
    where: SQL;
    userId?: string;
    cites: (element: SQL) => SQL;
  },
): Promise<number> {
  const { table, column } =
    params.from === "proposals"
      ? { table: sql`dreamer_proposals`, column: sql`citations` }
      : { table: sql`dreamer_labels`, column: sql`pieces` };
  const { matches, ofThePerson } = pieceMatcher(params, sql`x.${column}`);
  const changed = await executor.execute<{ id: string; empty: boolean }>(sql`
    update ${table} x
    set ${column} = coalesce((
      select jsonb_agg(c.e order by c.n)
      from jsonb_array_elements(x.${column}) with ordinality as c(e, n)
      where not ${matches(sql`c.e`)}
    ), '[]'::jsonb)
    where ${ofThePerson}
      and ${params.where}
      and exists (
        select 1 from jsonb_array_elements(x.${column}) as m(e)
        where ${matches(sql`m.e`)})
    returning x.id, x.${column} = '[]'::jsonb as empty`);
  const emptied = changed.rows.filter((row) => row.empty).map((row) => row.id);
  if (emptied.length > 0) {
    if (params.from === "proposals") {
      await executor
        .delete(schema.nocturneProposalsTable)
        .where(idArrayCondition(schema.nocturneProposalsTable.id, emptied));
      await deleteLabels(executor, "proposal", emptied);
    } else {
      await executor
        .delete(schema.nocturneLabelsTable)
        .where(idArrayCondition(schema.nocturneLabelsTable.id, emptied));
    }
  }
  return changed.rows.length;
}

/**
 * Which snapshot elements a removal takes: those `cites` keeps, with
 * `userId` only that person's; and a prefilter on the array `column` that
 * leaves out rows holding none of the person's pieces before any element is
 * read.
 */
function pieceMatcher(
  params: { userId?: string; cites: (element: SQL) => SQL },
  column: SQL,
): { matches: (element: SQL) => SQL; ofThePerson: SQL } {
  const { userId } = params;
  if (userId === undefined) {
    return { matches: params.cites, ofThePerson: sql`true` };
  }
  return {
    matches: (element) =>
      sql`(${element} ->> 'userId' = ${userId} and ${params.cites(element)})`,
    ofThePerson: sql`${column} @> jsonb_build_array(jsonb_build_object('userId', ${userId}::text))`,
  };
}

/**
 * Delete the curator trajectories (as `x`) that `where` keeps and whose
 * sources hold a piece `cites` keeps (with `userId`, only that person's): a
 * trajectory quotes its pieces anywhere in its turns, so it goes whole.
 */
async function purgeTrajectories(
  executor: Executor,
  params: { where: SQL; userId?: string; cites: (element: SQL) => SQL },
): Promise<number> {
  const { matches, ofThePerson } = pieceMatcher(params, sql`x.sources`);
  const deleted = await executor.execute(sql`
    delete from dreamer_curator_trajectories x
    where ${params.where}
      and ${ofThePerson}
      and exists (
        select 1 from jsonb_array_elements(x.sources) as m(e)
        where ${matches(sql`m.e`)})
    returning x.id`);
  return deleted.rows.length;
}

/**
 * Delete every curator trajectory whose sources a tombstone withdraws or
 * whose person is gone, by the rule withdrawals purge with: the sweep's
 * backstop for a withdrawal that did not purge. Returns how many it deleted.
 */
export async function purgeWithdrawnTrajectories(
  executor: Executor,
): Promise<number> {
  return purgeTrajectories(executor, {
    where: sql`true`,
    cites: (element) => withdrawnSourceSql(sql`x.organization_id`, element),
  });
}

/**
 * Whether the trajectory's `sources` hold a piece a tombstone withdraws or
 * whose person is gone: such a trajectory is never read, even before the
 * sweep deletes it.
 */
export function trajectoryWithdrawnSql(columns: {
  organizationId: SQL;
  sources: SQL;
}): SQL {
  return sql`exists (
    select 1 from jsonb_array_elements(${columns.sources}) as w(e)
    where ${withdrawnSourceSql(columns.organizationId, sql`w.e`)})`;
}

function withdrawnSourceSql(organizationId: SQL, element: SQL): SQL {
  return sql`(
    not exists (select 1 from "user" pu where pu.id = ${element} ->> 'userId')
    or ${nocturneSnapshotWithdrawnSql(organizationId, element)})`;
}

/**
 * Where `enforceWithdrawals` looks: an organization, or one person's session
 * in it (a retraction's).
 */
type WithdrawalScope =
  | { organizationId: string; userId?: undefined }
  | { organizationId: string; userId: string; sessionClass: string };

function inWithdrawalScope(
  scope: WithdrawalScope,
  columns: { organizationId: SQL; userId: SQL; pieceKey: SQL },
): SQL {
  const organization = sql`${columns.organizationId} = ${scope.organizationId}`;
  if (scope.userId === undefined) return organization;
  return sql`(${organization} and ${columns.userId} = ${scope.userId}
    and ${nocturneSessionClassSql(columns.pieceKey)} = ${scope.sessionClass})`;
}

/**
 * Bring the evidence in `scope` in line with the tombstones, by the one rule
 * (`nocturneWithdrawnSql`):
 * 1. each record a tombstone withdraws gets a tombstone of its own with what
 *    they take of it (`dreamer_withheld`; unknown when one withdraws all its
 *    unknown prompts), merged into any it had;
 * 2. those records are deleted, with the state of every unfinished run of
 *    the organization that quotes one;
 * 3. every snapshot piece a tombstone withdraws leaves the proposals and
 *    labels of the organization, a cut superseded since (no record left to
 *    be found by) too, and every curator trajectory whose sources hold one
 *    is deleted.
 * The caller holds the organization's run lock and its unfinished runs (see
 * the lock order of `nocturneEvidence`).
 */
async function enforceWithdrawals(
  tx: Transaction,
  scope: WithdrawalScope,
): Promise<{ records: number; snapshots: number }> {
  const { organizationId } = scope;
  const record = {
    organizationId: sql`r.organization_id`,
    userId: sql`r.user_id`,
    pieceKey: sql`r.session_id`,
  };
  const withdrawn = await tx.execute<{ id: string }>(sql`
    select r.id from dreamer_records r
    where ${inWithdrawalScope(scope, record)}
      and ${nocturneWithdrawnSql({ ...record, promptHashes: sql`r.prompt_hashes` })}
    order by r.id`);
  const ids = withdrawn.rows.map(({ id }) => id);
  if (ids.length > 0) {
    await tx.execute(sql`
      insert into dreamer_tombstones (organization_id, user_id, piece_key, reason, prompt_hashes)
      select r.organization_id, r.user_id, r.session_id,
        case when bool_or(t.reason = 'skipped') then 'skipped' else 'deleted' end,
        case when bool_or(dreamer_withheld(t.piece_key, t.prompt_hashes, t.direct, r.session_id, r.prompt_hashes) is null) then null
          else coalesce(array_agg(distinct w.h order by w.h) filter (where w.h is not null), '{}')
        end
      from dreamer_records r
      join dreamer_tombstones t
        on t.organization_id = r.organization_id and t.user_id = r.user_id
        and dreamer_withdraws(t.piece_key, t.prompt_hashes, t.direct, r.session_id, r.prompt_hashes)
      left join lateral unnest(dreamer_withheld(t.piece_key, t.prompt_hashes, t.direct, r.session_id, r.prompt_hashes)) w(h) on true
      where r.id = any(${sql.param(ids)}::uuid[])
      group by r.organization_id, r.user_id, r.session_id, r.prompt_hashes
      on conflict (organization_id, user_id, piece_key) do update set prompt_hashes = case
        when dreamer_tombstones.prompt_hashes is null or excluded.prompt_hashes is null then null
        else array(select distinct h from unnest(dreamer_tombstones.prompt_hashes || excluded.prompt_hashes) h order by h)
      end`);
    await lockRecords(tx, ids);
    await deleteRecords(tx, ids, { superseded: false });
    await scrubRuns(tx, { recordIds: ids, organizationIds: [organizationId] });
  }
  const cites = (element: SQL) =>
    sql`(${inWithdrawalScope(scope, {
      organizationId: sql`x.organization_id`,
      userId: sql`${element} ->> 'userId'`,
      pieceKey: sql`${element} ->> 'pieceKey'`,
    })} and ${nocturneSnapshotWithdrawnSql(sql`x.organization_id`, element)})`;
  let snapshots = 0;
  for (const from of ["proposals", "labels"] as const) {
    snapshots += await stripPieces(tx, {
      from,
      where: sql`x.organization_id = ${organizationId}`,
      userId: scope.userId,
      cites,
    });
  }
  await purgeTrajectories(tx, {
    where: sql`x.organization_id = ${organizationId}`,
    userId: scope.userId,
    cites,
  });
  return { records: ids.length, snapshots };
}

/**
 * An unfinished run of the organizations whose state quotes one of the
 * records loses its state and its claim: its worker can no longer save over
 * it, and the run starts again from its records (see
 * `NocturneRunModel.claim`). Its state is the core's, which holds the
 * entries' text inside, so it is dropped whole rather than in slices. A
 * finished run keeps only entry keys.
 */
async function scrubRuns(
  executor: Executor,
  params: { recordIds: string[]; organizationIds: string[] },
): Promise<void> {
  const { recordIds, organizationIds } = params;
  if (recordIds.length === 0 || organizationIds.length === 0) return;
  await executor.execute(sql`
    update dreamer_runs r
    set state = null, claim_token = null
    where r.status <> 'done'
      and r.organization_id = any(${sql.param(organizationIds)}::text[])
      and r.state is not null
      and exists (
        select 1 from unnest(${sql.param(recordIds)}::text[]) q(id)
        where position(q.id in r.state::text) > 0
      )`);
}
