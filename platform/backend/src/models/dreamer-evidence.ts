import { createHash } from "node:crypto";
import { and, eq, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import db, { schema, type Transaction } from "@/database";
import { canonicalRepoSql } from "@/services/dreamer-canonical-repo";
import type {
  DreamerEntryIdFloor,
  DreamerPieceRef,
  DreamerPieceSnapshot,
  DreamerProblem,
  DreamerPromptHash,
  DreamerRecordInput,
  DreamerStoredProblem,
  DreamerStoredTask,
  DreamerTask,
  DreamerTombstoneReason,
} from "@/types/dreamer";
import type { CodingSessionMinerState } from "@/types/session-upload";
import CodingSessionModel from "./coding-session";
import {
  type DreamerRunLease,
  dreamerTransaction,
  enableDreamerWrites,
  holdRun,
  holdRunTask,
} from "./dreamer-write";
import { idArrayCondition } from "./id-array-condition";

/**
 * The one door evidence goes through: every write of a record (an upload's
 * review, a CLI's POST, a re-mine) and every removal of one (its owner's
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
 *   withdrawn (`DreamerPromptHash`). What a tombstone withdraws is one rule
 *   (`dreamerWithdrawnSql`) that publication, every read of evidence,
 *   retraction, the run-start reconcile and the migration apply alike: a
 *   cut of the session that holds one of its prompts, or whose own prompts
 *   are unknown (a CLI's record, or one from before they were kept), is
 *   never published, and a record or snapshot piece that is one goes with
 *   it (`enforceWithdrawals`). Prompts unknown on the tombstone withdraw the
 *   whole session: every cut of it, its every snapshot piece, and every
 *   later cut.
 *
 * A piece is always named with its person (`DreamerPieceRef`): two people
 * may name a session alike.
 *
 * A run's write here (the Miner's outcome of a piece) carries the worker's
 * `lease`: the run's task and claim are checked in the same transaction,
 * and a worker that lost them changes nothing (`DreamerLostClaim`). Each
 * writes the session's miner state with it, so neither outlives the other.
 *
 * Lock order: a run's task row (a run's write only), then the advisory lock
 * of the piece's session (every cut of one session takes the same,
 * `dreamerSessionClassSql`), then the
 * organization's run lock (`lockDreamerOrganization`, which a new run takes
 * too: none starts between a retraction's scan of the runs and its commit),
 * then the organization's unfinished runs, then records in id order. A
 * run's own writes (`DreamerRunModel.saveState`, `saveOutput`) lock its row
 * before they read or link records, so a retraction and a run's write never
 * wait on each other in a circle, and a run saves nothing a retraction took
 * meanwhile.
 *
 * Session ids. The Miner cuts an upload `S` at its compactions into pieces
 * `S`, `S-c1`, `S-c2`, ... (`dreamer_core` `Session::pieces`); a CLI names
 * its records alike. Two rules read them, both here:
 * - A piece of the upload `S` (`dreamerPieceOfSessionSql`): `S`, or `S-c`
 *   and digits, unless that is an upload of the person's own: a raw
 *   `build-c1` is a session, not a cut of `build`.
 * - A piece's session (`dreamerSessionClassSql`): its key with every trailing
 *   `-c<digits>` stripped, which every cut of one upload shares. An upload
 *   whose own id ends so shares it with another: they wait on each other's
 *   locks, and a retraction whose prompts are unknown takes both.
 */
export const dreamerEvidence = {
  /** `reconcileDreamerEvidence` for one organization, in one transaction. */
  async reconcile(organizationId: string): Promise<DreamerEvidenceReconcile> {
    return dreamerTransaction((tx) =>
      reconcileDreamerEvidence(tx, organizationId),
    );
  },

  /**
   * The piece as it stands, for a step that publishes over it later: with
   * the hashes of its prompts, also tombstoned when it holds a withdrawn
   * prompt or its session has a tombstone whose prompts are unknown.
   */
  async read(params: {
    piece: DreamerPiece;
    promptHashes: DreamerPromptHash[] | null;
  }): Promise<DreamerPieceRead> {
    const { piece, promptHashes } = params;
    const [tombstoned, record] = await Promise.all([
      isTombstoned(db, { piece, promptHashes }),
      findRecord(db, piece),
    ]);
    return {
      tombstoned,
      version: evidenceVersionOf(record),
      idFloor: record?.entryIdFloor ?? null,
    };
  },

  /**
   * Write the piece's record. With a `version`, only while the piece still
   * is as it was read; else (a CLI's own record) over whatever is there.
   */
  async publish(params: {
    piece: DreamerPiece;
    version?: DreamerEvidenceVersion;
    record: DreamerPublishedRecord;
    lease?: DreamerRunLease;
    /** Saved with the record; not when the record is refused. */
    minerState?: DreamerMinerStateWrite;
  }): Promise<DreamerPublishOutcome> {
    const { piece, record, lease } = params;
    return dreamerTransaction(async (tx) => {
      await holdRunTask(tx, lease?.task);
      await lockSession(tx, piece);
      if (lease) await holdRun(tx, lease);
      const promptHashes = record.promptHashes ?? null;
      if (await isTombstoned(tx, { piece, promptHashes })) return "tombstoned";
      const before = await findRecord(tx, piece);
      if (
        params.version !== undefined &&
        params.version !== evidenceVersionOf(before)
      ) {
        return "stale";
      }
      const floor = await floorOf(tx, before);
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
      const table = schema.dreamerRecordsTable;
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
        ...(record.friction === undefined ? {} : { friction: record.friction }),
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

  /** A CLI's records, each published over whatever is there. */
  async publishRecords(params: {
    organizationId: string;
    userId: string;
    records: DreamerRecordInput[];
  }): Promise<{ created: number; updated: number }> {
    const counts = { created: 0, updated: 0 };
    for (const { sessionId, skipped: _, ...record } of params.records) {
      const outcome = await dreamerEvidence.publish({
        piece: {
          organizationId: params.organizationId,
          userId: params.userId,
          pieceKey: sessionId,
        },
        record,
      });
      // A tombstoned piece is dropped without a word: it stays retracted.
      if (outcome === "created" || outcome === "updated") counts[outcome]++;
    }
    return counts;
  },

  /**
   * Remove the records a re-mine replaced; they leave no tombstone. With
   * `minerState`, the session's miner state that no longer names them is
   * saved in the same transaction: a stop never leaves one without the other.
   */
  async supersede(params: {
    pieces: DreamerPiece[];
    minerState?: DreamerMinerStateWrite;
    lease?: DreamerRunLease;
  }): Promise<void> {
    const { lease } = params;
    const sessions = [...new Set(params.pieces.map(sessionLockKey))].sort();
    await dreamerTransaction(async (tx) => {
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
  }): Promise<DreamerPiece[]> {
    const table = schema.dreamerRecordsTable;
    const rows = await db
      .select({ pieceKey: table.sessionId })
      .from(table)
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.userId, params.userId),
          dreamerPieceOfSessionSql({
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
   * `retractDreamerUser` in a transaction of its own: before an account
   * deletion that cannot share one starts, so a failure stops it whole.
   */
  async retractUser(userId: string): Promise<void> {
    await dreamerTransaction((tx) => retractDreamerUser(tx, userId));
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
    reason: DreamerTombstoneReason;
    promptHashes?: DreamerPromptHash[];
    version?: DreamerEvidenceVersion;
    lease?: DreamerRunLease;
    /** Saved with the retraction; not when it is `stale`. */
    minerState?: DreamerMinerStateWrite;
  }): Promise<"retracted" | "stale"> {
    const { lease } = params;
    const piece = {
      organizationId: params.organizationId,
      userId: params.userId,
      pieceKey: params.pieceKey,
    };
    return dreamerTransaction(async (tx) => {
      await holdRunTask(tx, lease?.task);
      await lockSession(tx, piece);
      await lockDreamerOrganization(tx, piece.organizationId);
      await lockUnfinishedRuns(
        tx,
        sql`organization_id = ${piece.organizationId}`,
      );
      if (lease) await holdRun(tx, lease);
      const record = await findRecord(tx, piece);
      if (
        params.version !== undefined &&
        params.version !== evidenceVersionOf(record)
      ) {
        return "stale";
      }
      const withdrawn = withdrawnOf({
        record,
        given: params.promptHashes,
        tombstone: await findTombstone(tx, piece),
      });
      await tombstone(tx, { piece, reason: params.reason, withdrawn });
      await enforceWithdrawals(tx, {
        organizationId: piece.organizationId,
        userId: piece.userId,
        sessionClass: sessionClassOf(piece.pieceKey),
      });
      await saveMinerState(tx, params.minerState);
      return "retracted";
    });
  },
};

/** A session's miner state, written in the transaction of the evidence it names. */
export type DreamerMinerStateWrite = {
  codingSessionId: string;
  state: CodingSessionMinerState;
};

async function saveMinerState(
  tx: Transaction,
  write: DreamerMinerStateWrite | undefined,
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
export async function retractDreamerUser(
  executor: Transaction,
  userId: string,
): Promise<void> {
  await enableDreamerWrites(executor);
  // In one order, so two deletions lock their organizations without a cycle.
  const organizations = await executor
    .selectDistinct({ id: schema.dreamerRecordsTable.organizationId })
    .from(schema.dreamerRecordsTable)
    .where(eq(schema.dreamerRecordsTable.userId, userId))
    .orderBy(schema.dreamerRecordsTable.organizationId);
  const organizationIds = organizations.map(({ id }) => id);
  for (const id of organizationIds) {
    await lockDreamerOrganization(executor, id);
  }
  await lockUnfinishedRuns(
    executor,
    sql`organization_id in (
      select r.organization_id from dreamer_records r where r.user_id = ${userId})`,
  );
  const records = await executor
    .select({ id: schema.dreamerRecordsTable.id })
    .from(schema.dreamerRecordsTable)
    .where(eq(schema.dreamerRecordsTable.userId, userId));
  const recordIds = records.map(({ id }) => id);
  if (recordIds.length > 0) {
    await lockRecords(executor, recordIds);
    await snapshotCitations(
      executor,
      sql`exists (
        select 1 from dreamer_records ur
        where ur.user_id = ${userId}
          and ur.id in (${proposalRecordIds(sql`p.id`)})
      )`,
    );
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
export function dreamerWithdrawnSql(piece: {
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
 * `text[]` `dreamerWithdrawnSql` reads; null when it keeps none (unknown).
 */
export function dreamerSnapshotHashesSql(hashes: SQL): SQL {
  return sql`(case when jsonb_typeof(${hashes}) = 'array'
    then array(select jsonb_array_elements_text(${hashes})) end)`;
}

/**
 * The pieces of the rows `from` (a `from ... where` clause) reaches, by their
 * `userId` and `pieceKey` expressions: a sorted jsonb array of
 * `DreamerPieceRef`s, `[]` for none. With `promptHashes` and
 * `intentPrompts` (jsonb expressions, alike for every row of a piece), a
 * snapshot's `DreamerPieceSnapshot`s.
 */
export function pieceRefsOf(params: {
  userId: SQL;
  pieceKey: SQL;
  promptHashes?: SQL;
  intentPrompts?: SQL;
  from: SQL;
}): SQL<DreamerPieceSnapshot[]> {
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
  return sql<DreamerPieceSnapshot[]>`coalesce((
    select jsonb_agg(d.piece order by d.piece)
    from (
      select distinct ${piece} as piece
      ${params.from}
    ) d
  ), '[]'::jsonb)`;
}

/**
 * Whether the person's piece `pieceKey` is a piece of their upload
 * `sessionId` (see "Session ids" at `dreamerEvidence`).
 */
export function dreamerPieceOfSessionSql(params: {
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
export async function lockDreamerOrganization(
  tx: Transaction,
  organizationId: string,
): Promise<void> {
  await lockKey(tx, `dreamer_runs:${organizationId}`);
}

/** A person's piece in an organization: a record's `sessionId` (a session, or `<session>-c1`, ...). */
export type DreamerPiece = DreamerPieceRef & { organizationId: string };

/**
 * The SHA-256 of a prompt's session, its place among the session's prompts
 * and its text.
 */
export function dreamerPromptHash(params: {
  sessionId: string;
  position: number;
  text: string;
}): DreamerPromptHash {
  return sha256(
    JSON.stringify([params.sessionId, params.position, params.text]),
  ) as DreamerPromptHash;
}

/**
 * A piece's name in a run and in the core: one per person and piece, and it
 * says neither, as the Curator's agent reads it.
 */
export type DreamerPieceId = string & { readonly __brand: "DreamerPieceId" };

export function dreamerPieceId(piece: DreamerPieceRef): DreamerPieceId {
  return sha256(JSON.stringify([piece.userId, piece.pieceKey])).slice(
    0,
    16,
  ) as DreamerPieceId;
}

/**
 * The evidence of a piece as a step read it: its record and the content of
 * each entry, or that it has none. An identical resend keeps it.
 */
export type DreamerEvidenceVersion = string & {
  readonly __brand: "DreamerEvidenceVersion";
};

export type DreamerPieceRead = {
  tombstoned: boolean;
  version: DreamerEvidenceVersion;
  /** The record's next free entry numbers; null without a record, or one from before they were kept. */
  idFloor: DreamerEntryIdFloor | null;
};

export type DreamerPublishOutcome =
  | "created"
  | "updated"
  /** The piece is retracted: never evidence again. */
  | "tombstoned"
  /** The piece changed since the caller read it: nothing was written. */
  | "stale";

export type DreamerPublishedRecord = Omit<
  DreamerRecordInput,
  "sessionId" | "skipped" | "tasks" | "problems"
> & {
  tasks: DreamerStoredTask[];
  problems: DreamerStoredProblem[];
  friction?: number | null;
  /** Of each prompt the Miner reviewed; none for a CLI's record. */
  promptHashes?: DreamerPromptHash[];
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
    tasks: DreamerStoredTask[];
    problems: DreamerStoredProblem[];
  } | null,
): DreamerEvidenceVersion {
  if (!record) return "absent" as DreamerEvidenceVersion;
  const prompts = (entry: { promptHashes?: DreamerPromptHash[] }) =>
    [...new Set(entry.promptHashes ?? [])].sort().join(",");
  const entries = [
    ...record.tasks.map(
      (task) => `${task.id}=${taskHash(task)}@${prompts(task)}`,
    ),
    ...record.problems.map(
      (problem) => `${problem.id}=${problemHash(problem)}@${prompts(problem)}`,
    ),
  ].sort();
  return `${record.id}:${sha256(JSON.stringify([record.repo, record.day, entries]))}` as DreamerEvidenceVersion;
}

/**
 * The records a proposal's entries come from: its lessons' own cases and
 * their insights' entries. Citation snapshots and the live citations of a
 * proposal not snapshotted yet both read it.
 */
export function proposalRecordIds(proposalId: SQL): SQL {
  return sql`
    select ple.record_id from ${schema.dreamerProposalLessonsTable} pl
    join ${schema.dreamerLessonEntriesTable} ple on ple.lesson_id = pl.lesson_id
    where pl.proposal_id = ${proposalId}
    union
    select pie.record_id from ${schema.dreamerProposalLessonsTable} pl2
    join ${schema.dreamerLessonInsightsTable} pli on pli.lesson_id = pl2.lesson_id
    join ${schema.dreamerInsightEntriesTable} pie on pie.insight_id = pli.insight_id
    where pl2.proposal_id = ${proposalId}`;
}

/**
 * Snapshot the citations of the proposals (`p`) that have none yet and that
 * `where` keeps, from the records their links reach now; `[]` when none is
 * left. Returns how many it wrote.
 */
async function snapshotCitations(
  executor: Transaction | typeof db,
  where: SQL,
): Promise<number> {
  const written = await executor.execute(sql`
    update dreamer_proposals p
    set citations = coalesce((
      select jsonb_agg(jsonb_build_object(
        'pieceKey', r.session_id,
        'userId', r.user_id,
        'canonicalRepo', ${canonicalRepoSql(sql`r.repo`)},
        'day', r.day::text,
        'contentHash', null::text,
        'promptHashes', to_jsonb(r.prompt_hashes)
      ) order by r.user_id, r.session_id)
      from dreamer_records r
      where r.id in (${proposalRecordIds(sql`p.id`)})
    ), '[]'::jsonb)
    where p.citations is null and ${where}
    returning 1`);
  return written.rows.length;
}

/** Proposals left with no citation after a run dropped pieces: deleted with their labels. */
async function deleteUncitedProposals(
  executor: Transaction | typeof db,
  where: SQL,
): Promise<void> {
  const gone = await executor.execute<{ id: string }>(sql`
    delete from dreamer_proposals p
    where p.citations = '[]'::jsonb and ${where}
    returning p.id`);
  await deleteLabels(
    executor,
    "proposal",
    gone.rows.map(({ id }) => id),
  );
}

/** How many rows each step of a reconcile changed; all zero when there was nothing to do. */
export type DreamerEvidenceReconcile = {
  tombstonedDeleted: number;
  tombstonedSkipped: number;
  recordsRetracted: number;
  snapshotsStripped: number;
  proposalsSnapshotted: number;
  labelsBackfilled: number;
};

/**
 * Brings the organization's evidence in line with the tombstones before a
 * run reads it. Idempotent: a second call changes
 * nothing. The migration that added the tombstones ran the same steps once.
 *
 * 1. A piece the miner state has a record for but `dreamer_records` has not
 *    was deleted by its owner: tombstone it.
 * 2. A piece the Miner skipped as private: tombstone it.
 * 3. Enforce the tombstones (`enforceWithdrawals`): every record one
 *    withdraws (one recreated by a v1 upload, a skipped piece's earlier
 *    record, every cut of a session whose withdrawn prompts are unknown, a
 *    cut that may hold a withdrawn prompt) is tombstoned with what it takes
 *    and deleted, and every snapshot piece one withdraws leaves its proposal
 *    or label (a delete that bypassed `retract` left it there).
 * 4. Snapshot the citations of every proposal that has none yet, from its
 *    lessons' entries and insights; `[]` when no record is left. A legacy
 *    citation has no content hash; its prompt hashes are its record's
 *    (null, unknown, for a record from before they were kept).
 * 5. Give every insight label the pieces its insight cites, with their
 *    records' prompt hashes.
 */
async function reconcileDreamerEvidence(
  executor: Transaction,
  organizationId: string,
): Promise<DreamerEvidenceReconcile> {
  const inOrg = (column: SQL): SQL => sql`${column} = ${organizationId}`;
  await lockDreamerOrganization(executor, organizationId);
  await lockUnfinishedRuns(executor, inOrg(sql`organization_id`));

  const tombstone = (reason: "deleted" | "skipped", piece: SQL) =>
    executor.execute(sql`
      insert into dreamer_tombstones (organization_id, user_id, piece_key, reason, direct)
      select distinct cs.organization_id, cs.user_id, piece.key, ${reason}, true
      from coding_sessions cs
      cross join lateral jsonb_each(
        case when jsonb_typeof(cs.miner_state -> 'pieces') = 'object'
          then cs.miner_state -> 'pieces' else '{}'::jsonb end
      ) as piece
      where ${inOrg(sql`cs.organization_id`)} and ${piece}
      on conflict do nothing
      returning 1`);

  const deleted = await tombstone(
    "deleted",
    sql`jsonb_typeof(piece.value -> 'record') = 'object'
      and not exists (
        select 1 from dreamer_records r
        where r.organization_id = cs.organization_id
          and r.user_id = cs.user_id
          and r.session_id = piece.key
      )`,
  );
  const skipped = await tombstone(
    "skipped",
    sql`jsonb_typeof(piece.value -> 'skipped') = 'string'`,
  );

  const enforced = await enforceWithdrawals(executor, { organizationId });

  const snapshotted =
    enforced.snapshotted +
    (await snapshotCitations(executor, inOrg(sql`p.organization_id`)));

  const labeled = await executor.execute(sql`
    update dreamer_labels l
    set pieces = ${pieceRefsOf({
      userId: sql`r.user_id`,
      pieceKey: sql`r.session_id`,
      promptHashes: sql`to_jsonb(r.prompt_hashes)`,
      from: sql`
        from dreamer_insight_entries ie
        join dreamer_records r on r.id = ie.record_id
        where ie.insight_id = l.target_id`,
    })}
    where l.target_type = 'insight' and l.pieces is null
      and l.organization_id = ${organizationId}
    returning 1`);

  return {
    tombstonedDeleted: deleted.rows.length,
    tombstonedSkipped: skipped.rows.length,
    recordsRetracted: enforced.records,
    snapshotsStripped: enforced.snapshots,
    proposalsSnapshotted: snapshotted,
    labelsBackfilled: labeled.rows.length,
  };
}

// === internal ===

type Executor = Transaction | typeof db;

type StoredRecord = {
  id: string;
  repo: string | null;
  day: string;
  tasks: DreamerStoredTask[];
  problems: DreamerStoredProblem[];
  entryIdFloor: DreamerEntryIdFloor | null;
  promptHashes: DreamerPromptHash[] | null;
};

/**
 * Writers of every cut of one session take turns, so a check and its write
 * see the same session, however each cuts it.
 */
async function lockSession(
  tx: Transaction,
  piece: DreamerPiece,
): Promise<void> {
  await lockKey(tx, sessionLockKey(piece));
}

async function lockKey(tx: Transaction, key: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`,
  );
}

function sessionLockKey(piece: DreamerPiece): string {
  return `dreamer_session:${JSON.stringify([piece.organizationId, piece.userId, sessionClassOf(piece.pieceKey)])}`;
}

/**
 * The session of a piece key, as SQL: the key with every trailing
 * `-c<digits>` stripped (see "Session ids" at `dreamerEvidence`). Written
 * out, not bound, so it matches the indexes on it.
 */
function dreamerSessionClassSql(pieceKey: SQL | AnyPgColumn): SQL {
  return sql`regexp_replace(${pieceKey}, '(-c[0-9]+)+$', '')`;
}

/** `dreamerSessionClassSql`, in TypeScript. */
function sessionClassOf(pieceKey: string): string {
  return pieceKey.replace(/(-c[0-9]+)+$/, "");
}

/**
 * What a retraction withdraws: the hashes of the prompts, or `unknown`,
 * which withdraws the whole session.
 */
type Withdrawn =
  | { kind: "known"; hashes: DreamerPromptHash[] }
  | { kind: "unknown" };

/**
 * The prompts a retraction of the piece withdraws: those the caller gives,
 * its record holds and an earlier tombstone named. Unknown when its record
 * names none and the caller gives none, or, with neither a record nor
 * hashes given, when no tombstone named any: a retraction repeated after
 * the record went keeps what the first withdrew.
 */
function withdrawnOf(params: {
  record: StoredRecord | null;
  given: DreamerPromptHash[] | undefined;
  tombstone: { promptHashes: DreamerPromptHash[] | null } | null;
}): Withdrawn {
  const { record, given, tombstone } = params;
  const known = (...sets: Array<DreamerPromptHash[] | null | undefined>) => ({
    kind: "known" as const,
    hashes: [...new Set(sets.flatMap((set) => set ?? []))],
  });
  if (given !== undefined) {
    return known(given, record?.promptHashes, tombstone?.promptHashes);
  }
  if (record) {
    return record.promptHashes === null
      ? { kind: "unknown" }
      : known(record.promptHashes, tombstone?.promptHashes);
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
    piece: DreamerPiece;
    reason: DreamerTombstoneReason;
    withdrawn: Withdrawn;
  },
): Promise<void> {
  const tombstones = schema.dreamerTombstonesTable;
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
    .select({ id: schema.dreamerRecordsTable.id })
    .from(schema.dreamerRecordsTable)
    .where(idArrayCondition(schema.dreamerRecordsTable.id, ids))
    .orderBy(schema.dreamerRecordsTable.id)
    .for("update");
}

async function findTombstone(
  tx: Transaction,
  piece: DreamerPiece,
): Promise<{ promptHashes: DreamerPromptHash[] | null } | null> {
  const table = schema.dreamerTombstonesTable;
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
 * records (see the lock order of `dreamerEvidence`).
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
 * (null: unknown, a CLI's record) (`dreamerWithdrawnSql`).
 */
async function isTombstoned(
  executor: Executor,
  params: { piece: DreamerPiece; promptHashes: DreamerPromptHash[] | null },
): Promise<boolean> {
  const { piece, promptHashes } = params;
  const rows = await executor.execute(
    sql`select ${dreamerWithdrawnSql({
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
  piece: DreamerPiece,
): Promise<StoredRecord | null> {
  const table = schema.dreamerRecordsTable;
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
 * The next free number of each kind: past the kept floor, the entries now,
 * and every id a link still names (a record from before the floor was kept
 * has only these).
 */
async function floorOf(
  tx: Transaction,
  record: StoredRecord | null,
): Promise<DreamerEntryIdFloor> {
  const floor: DreamerEntryIdFloor = {
    t: record?.entryIdFloor?.t ?? 0,
    p: record?.entryIdFloor?.p ?? 0,
  };
  if (!record) return floor;
  const linked = await tx.execute<{ entry_id: string }>(sql`
    select entry_id from dreamer_insight_entries where record_id = ${record.id}
    union
    select entry_id from dreamer_lesson_entries where record_id = ${record.id}`);
  for (const id of [
    ...record.tasks.map((task) => task.id),
    ...record.problems.map((problem) => problem.id),
    ...linked.rows.map((row) => row.entry_id),
  ]) {
    const parsed = parseEntryId(id);
    if (parsed) floor[parsed.kind] = Math.max(floor[parsed.kind], parsed.n + 1);
  }
  return floor;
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
  floor: DreamerEntryIdFloor;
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

function taskHash(task: DreamerTask): string {
  return sha256(
    JSON.stringify(["task", task.did, task.skill ?? null, task.steps ?? ""]),
  );
}

function problemHash(problem: DreamerProblem): string {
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
export function sha256(text: string): string {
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
  const entries = schema.dreamerInsightEntriesTable;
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
 * deleted; so is a lesson left with no case of its own, and, unless the
 * records were superseded, an emptied insight's label.
 */
async function deleteRecords(
  executor: Transaction,
  recordIds: string[],
  params: { superseded: boolean },
): Promise<void> {
  const insightEntries = schema.dreamerInsightEntriesTable;
  const lessonEntries = schema.dreamerLessonEntriesTable;
  const insightIds = (
    await executor
      .selectDistinct({ id: insightEntries.insightId })
      .from(insightEntries)
      .where(idArrayCondition(insightEntries.recordId, recordIds))
  ).map((row) => row.id);
  const lessonIds = (
    await executor
      .selectDistinct({ id: lessonEntries.lessonId })
      .from(lessonEntries)
      .where(idArrayCondition(lessonEntries.recordId, recordIds))
  ).map((row) => row.id);
  // Accounted for: a withdrawal tombstoned them already, with what it takes
  // of each; a re-mine or the person's deletion leaves no tombstone.
  await executor.execute(
    sql`select set_config('dreamer.accounted', 'on', true)`,
  );
  await executor
    .delete(schema.dreamerRecordsTable)
    .where(idArrayCondition(schema.dreamerRecordsTable.id, recordIds));
  await executor.execute(
    sql`select set_config('dreamer.accounted', 'off', true)`,
  );
  const gone = await deleteEmptyInsights(executor, insightIds);
  if (!params.superseded) await deleteLabels(executor, "insight", gone);
  if (params.superseded || lessonIds.length === 0) return;
  const lessons = schema.dreamerLessonsTable;
  await executor
    .delete(lessons)
    .where(
      and(
        idArrayCondition(lessons.id, lessonIds),
        sql`not exists (select 1 from ${lessonEntries} e where e.lesson_id = ${lessons.id})`,
      ),
    );
}

/**
 * After entries left the insights: one left with none is deleted, and the
 * others keep only the quotes of entries they still have (a quote is its
 * entry's text, which goes with it).
 */
async function deleteEmptyInsights(
  executor: Executor,
  insightIds: string[],
): Promise<string[]> {
  if (insightIds.length === 0) return [];
  const insights = schema.dreamerInsightsTable;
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
        sql`not exists (select 1 from ${schema.dreamerInsightEntriesTable} e where e.insight_id = ${insights.id})`,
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
  const labels = schema.dreamerLabelsTable;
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
    where jsonb_typeof(x.${column}) = 'array'
      and ${ofThePerson}
      and ${params.where}
      and exists (
        select 1 from jsonb_array_elements(x.${column}) as m(e)
        where ${matches(sql`m.e`)})
    returning x.id, x.${column} = '[]'::jsonb as empty`);
  const emptied = changed.rows.filter((row) => row.empty).map((row) => row.id);
  if (emptied.length > 0) {
    if (params.from === "proposals") {
      await deleteUncitedProposals(
        executor,
        sql`p.id = any(${sql.param(emptied)}::uuid[])`,
      );
    } else {
      await executor
        .delete(schema.dreamerLabelsTable)
        .where(idArrayCondition(schema.dreamerLabelsTable.id, emptied));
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
    or ${dreamerWithdrawnSql({
      organizationId,
      userId: sql`${element} ->> 'userId'`,
      pieceKey: sql`${element} ->> 'pieceKey'`,
      promptHashes: dreamerSnapshotHashesSql(sql`${element} -> 'promptHashes'`),
    })})`;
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
    and ${dreamerSessionClassSql(columns.pieceKey)} = ${scope.sessionClass})`;
}

/**
 * Bring the evidence in `scope` in line with the tombstones, by the one rule
 * (`dreamerWithdrawnSql`) direct retraction, the run-start reconcile and the
 * migration that added the tombstones share:
 * 1. each record a tombstone withdraws gets a tombstone of its own with what
 *    they take of it (`dreamer_withheld`; unknown when one withdraws all its
 *    unknown prompts), merged into any it had: the same statement as the
 *    migration's;
 * 2. those records are deleted (the citations of a proposal not snapshotted
 *    yet are snapshotted first, so it loses only them), with the state of
 *    every unfinished run of the organization that quotes one;
 * 3. every snapshot piece a tombstone withdraws leaves the proposals and
 *    labels of the organization, a cut superseded since (no record left to
 *    be found by) too, and every curator trajectory whose sources hold one
 *    is deleted.
 * The caller holds the organization's run lock and its unfinished runs (see
 * the lock order of `dreamerEvidence`).
 */
async function enforceWithdrawals(
  tx: Transaction,
  scope: WithdrawalScope,
): Promise<{ records: number; snapshotted: number; snapshots: number }> {
  const { organizationId } = scope;
  let snapshotted = 0;
  const recordsInScope = inWithdrawalScope(scope, {
    organizationId: sql`r.organization_id`,
    userId: sql`r.user_id`,
    pieceKey: sql`r.session_id`,
  });
  const withdrawn = await tx.execute<{ id: string }>(sql`
    select r.id from dreamer_records r
    where ${recordsInScope}
      and ${dreamerWithdrawnSql({
        organizationId: sql`r.organization_id`,
        userId: sql`r.user_id`,
        pieceKey: sql`r.session_id`,
        promptHashes: sql`r.prompt_hashes`,
      })}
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
    snapshotted = await snapshotCitations(
      tx,
      sql`p.organization_id = ${organizationId}
        and exists (
          select 1 from (${proposalRecordIds(sql`p.id`)}) pr
          where pr.record_id = any(${sql.param(ids)}::uuid[])
        )`,
    );
    await deleteRecords(tx, ids, { superseded: false });
    await scrubRuns(tx, { recordIds: ids, organizationIds: [organizationId] });
  }
  const cites = (element: SQL) =>
    sql`(${inWithdrawalScope(scope, {
      organizationId: sql`x.organization_id`,
      userId: sql`${element} ->> 'userId'`,
      pieceKey: sql`${element} ->> 'pieceKey'`,
    })} and ${dreamerWithdrawnSql({
      organizationId: sql`x.organization_id`,
      userId: sql`${element} ->> 'userId'`,
      pieceKey: sql`${element} ->> 'pieceKey'`,
      promptHashes: dreamerSnapshotHashesSql(sql`${element} -> 'promptHashes'`),
    })})`;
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
  return { records: ids.length, snapshotted, snapshots };
}

/**
 * An unfinished run of the organizations whose state quotes one of the
 * records loses its state and its claim: its worker can no longer save over
 * it, and the run starts again from its records (see
 * `DreamerRunModel.claim`). Its state is the core's, which holds the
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
