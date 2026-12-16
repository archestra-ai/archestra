import { createHash } from "node:crypto";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import db, { schema, type Transaction, withDbTransaction } from "@/database";
import { canonicalRepoSql } from "@/services/dreamer-canonical-repo";
import type {
  DreamerEntryIdFloor,
  DreamerProblem,
  DreamerRecordInput,
  DreamerStoredProblem,
  DreamerStoredTask,
  DreamerTask,
  DreamerTombstoneReason,
} from "@/types/dreamer";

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
 *   labels) and every label, and the state of every unfinished run
 *   that quotes the record.
 */
export const dreamerEvidence = {
  /** `reconcileDreamerEvidence` for one organization, in one transaction. */
  async reconcile(organizationId: string): Promise<DreamerEvidenceReconcile> {
    return withDbTransaction((tx) =>
      reconcileDreamerEvidence(tx, organizationId),
    );
  },

  /** The piece as it stands, for a step that publishes over it later. */
  async read(piece: DreamerPiece): Promise<DreamerPieceRead> {
    const [tombstoned, record] = await Promise.all([
      isTombstoned(db, piece),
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
  }): Promise<DreamerPublishOutcome> {
    const { piece, record } = params;
    return withDbTransaction(async (tx) => {
      await lockPiece(tx, piece);
      if (await isTombstoned(tx, piece)) return "tombstoned";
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

  /** Remove the records a re-mine replaced; they leave no tombstone. */
  async supersede(pieces: DreamerPiece[]): Promise<void> {
    for (const piece of pieces) {
      await withDbTransaction(async (tx) => {
        await lockPiece(tx, piece);
        await tx.execute(
          sql`select set_config('dreamer.supersede', 'on', true)`,
        );
        const record = await findRecord(tx, piece);
        if (record) await deleteRecords(tx, [record.id], { superseded: true });
      });
    }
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
          sql`(${table.sessionId} = ${params.sessionId}
            or left(${table.sessionId}, length(${params.sessionId}) + 2) = ${params.sessionId} || '-c')`,
          sql`not (${table.sessionId} = any(${sql.param(params.keep)}::text[]))`,
        ),
      );
    return rows.map(({ pieceKey }) => ({
      organizationId: params.organizationId,
      userId: params.userId,
      pieceKey,
    }));
  },

  /** Take the piece back for good; idempotent. */
  async retract(params: {
    organizationId: string;
    userId: string;
    pieceKey: string;
    reason: DreamerTombstoneReason;
  }): Promise<void> {
    const piece = {
      organizationId: params.organizationId,
      userId: params.userId,
      pieceKey: params.pieceKey,
    };
    await withDbTransaction(async (tx) => {
      await lockPiece(tx, piece);
      await tx
        .insert(schema.dreamerTombstonesTable)
        .values({ ...piece, reason: params.reason })
        .onConflictDoNothing();
      const record = await findRecord(tx, piece);
      if (record) {
        await snapshotCitations(
          tx,
          sql`p.organization_id = ${piece.organizationId}
            and ${record.id} in (${proposalRecordIds(sql`p.id`)})`,
        );
        await deleteRecords(tx, [record.id], { superseded: false });
        await scrubRuns(tx, [record.id]);
      }
      await stripCitations(tx, {
        where: sql`p.organization_id = ${piece.organizationId}`,
        cites: { userId: piece.userId, pieceKey: piece.pieceKey },
      });
      await stripLabelPieces(tx, {
        where: sql`l.organization_id = ${piece.organizationId}`,
        pieceKeys: [piece.pieceKey],
      });
    });
  },
};

/**
 * Take back everything of the person before their user row is deleted, on
 * the caller's executor (the deletion's transaction): their records, their
 * pieces in every proposal snapshot and label, and the unfinished
 * runs that quote them. Tombstones need no help: they cascade with the user.
 */
export async function retractDreamerUser(
  executor: Transaction | typeof db,
  userId: string,
): Promise<void> {
  const keys = await executor.execute<{ key: string }>(sql`
    select r.session_id as key from dreamer_records r where r.user_id = ${userId}
    union
    select t.piece_key from dreamer_tombstones t where t.user_id = ${userId}
    union
    select e ->> 'pieceKey' from dreamer_proposals p
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(p.citations) = 'array' then p.citations else '[]'::jsonb end
    ) e
    where e ->> 'userId' = ${userId}`);
  const records = await executor
    .select({ id: schema.dreamerRecordsTable.id })
    .from(schema.dreamerRecordsTable)
    .where(eq(schema.dreamerRecordsTable.userId, userId));
  const recordIds = records.map(({ id }) => id);
  if (recordIds.length > 0) {
    await snapshotCitations(
      executor,
      sql`exists (
        select 1 from dreamer_records ur
        where ur.user_id = ${userId}
          and ur.id in (${proposalRecordIds(sql`p.id`)})
      )`,
    );
    await deleteRecords(executor, recordIds, { superseded: false });
    await scrubRuns(executor, recordIds);
  }
  await stripCitations(executor, { where: sql`true`, cites: { userId } });
  await stripLabelPieces(executor, {
    where: sql`true`,
    pieceKeys: keys.rows.map(({ key }) => key),
  });
}

/** A person's piece: a record's `sessionId` (a session, or `<session>-c1`, ...). */
export type DreamerPiece = {
  organizationId: string;
  userId: string;
  pieceKey: string;
};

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
  "sessionId" | "skipped"
> & { friction?: number | null };

/** The version of a record's evidence, or of its absence. */
export function evidenceVersionOf(
  record: {
    id: string;
    tasks: DreamerTask[];
    problems: DreamerProblem[];
  } | null,
): DreamerEvidenceVersion {
  if (!record) return "absent" as DreamerEvidenceVersion;
  const entries = [
    ...record.tasks.map((task) => `${task.id}=${taskHash(task)}`),
    ...record.problems.map(
      (problem) => `${problem.id}=${problemHash(problem)}`,
    ),
  ].sort();
  return `${record.id}:${sha256(JSON.stringify(entries))}` as DreamerEvidenceVersion;
}

/**
 * The records a proposal's entries come from: its lessons' own cases and
 * their insights' entries. Citation snapshots and the audience of a proposal
 * not snapshotted yet both read it.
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
export async function snapshotCitations(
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
        'contentHash', null::text
      ) order by r.user_id, r.session_id)
      from dreamer_records r
      where r.id in (${proposalRecordIds(sql`p.id`)})
    ), '[]'::jsonb)
    where p.citations is null and ${where}
    returning 1`);
  return written.rows.length;
}

/** Proposals left with no citation after a run dropped pieces: deleted with their labels. */
export async function deleteUncitedProposals(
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
  proposalsSnapshotted: number;
  labelsBackfilled: number;
};

/**
 * Brings the organization's evidence (all organizations' without one) in line
 * with the tombstones before a run reads it. Idempotent: a second call changes
 * nothing. The migration that added the tombstones ran the same steps once.
 *
 * 1. A piece the miner state has a record for but `dreamer_records` has not
 *    was deleted by its owner: tombstone it.
 * 2. A piece the Miner skipped as private: tombstone it.
 * 3. Delete every record of a tombstoned piece (one recreated by a v1 upload,
 *    or a skipped piece's earlier record); its links cascade.
 * 4. Snapshot the citations of every proposal that has none yet, from its
 *    lessons' entries and insights; `[]` when no record is left. A legacy
 *    citation has no content hash.
 * 5. Give every insight label the pieces its insight cites.
 */
async function reconcileDreamerEvidence(
  executor: Transaction | typeof db,
  organizationId?: string,
): Promise<DreamerEvidenceReconcile> {
  const inOrg = (column: SQL): SQL =>
    organizationId === undefined
      ? sql`true`
      : sql`${column} = ${organizationId}`;

  const tombstone = (reason: "deleted" | "skipped", piece: SQL) =>
    executor.execute(sql`
      insert into dreamer_tombstones (organization_id, user_id, piece_key, reason)
      select distinct cs.organization_id, cs.user_id, piece.key, ${reason}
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

  const retracted = await executor.execute(sql`
    delete from dreamer_records r
    using dreamer_tombstones t
    where t.organization_id = r.organization_id
      and t.user_id = r.user_id
      and t.piece_key = r.session_id
      and ${inOrg(sql`r.organization_id`)}
    returning 1`);

  const snapshotted = await snapshotCitations(
    executor,
    inOrg(sql`p.organization_id`),
  );

  const labeled = await executor.execute(sql`
    update dreamer_labels l
    set piece_keys = coalesce((
      select jsonb_agg(distinct r.session_id order by r.session_id)
      from dreamer_insight_entries ie
      join dreamer_records r on r.id = ie.record_id
      where ie.insight_id = l.target_id
    ), '[]'::jsonb)
    where l.target_type = 'insight' and l.piece_keys is null
      and ${inOrg(sql`l.organization_id`)}
    returning 1`);

  return {
    tombstonedDeleted: deleted.rows.length,
    tombstonedSkipped: skipped.rows.length,
    recordsRetracted: retracted.rows.length,
    proposalsSnapshotted: snapshotted,
    labelsBackfilled: labeled.rows.length,
  };
}

// === internal ===

type Executor = Transaction | typeof db;

type StoredRecord = {
  id: string;
  tasks: DreamerStoredTask[];
  problems: DreamerStoredProblem[];
  entryIdFloor: DreamerEntryIdFloor | null;
};

/** Writers of one piece take turns, so a check and its write see the same piece. */
async function lockPiece(tx: Transaction, piece: DreamerPiece): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`dreamer_piece:${piece.organizationId}:${piece.userId}:${piece.pieceKey}`}, 0))`,
  );
}

async function isTombstoned(
  executor: Executor,
  piece: DreamerPiece,
): Promise<boolean> {
  const table = schema.dreamerTombstonesTable;
  const [row] = await executor
    .select({ pieceKey: table.pieceKey })
    .from(table)
    .where(
      and(
        eq(table.organizationId, piece.organizationId),
        eq(table.userId, piece.userId),
        eq(table.pieceKey, piece.pieceKey),
      ),
    )
    .limit(1);
  return row !== undefined;
}

async function findRecord(
  executor: Executor,
  piece: DreamerPiece,
): Promise<StoredRecord | null> {
  const table = schema.dreamerRecordsTable;
  const [row] = await executor
    .select({
      id: table.id,
      tasks: table.tasks,
      problems: table.problems,
      entryIdFloor: table.entryIdFloor,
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
  executor: Executor,
  recordIds: string[],
  params: { superseded: boolean },
): Promise<void> {
  const insightEntries = schema.dreamerInsightEntriesTable;
  const lessonEntries = schema.dreamerLessonEntriesTable;
  const insightIds = (
    await executor
      .selectDistinct({ id: insightEntries.insightId })
      .from(insightEntries)
      .where(inArray(insightEntries.recordId, recordIds))
  ).map((row) => row.id);
  const lessonIds = (
    await executor
      .selectDistinct({ id: lessonEntries.lessonId })
      .from(lessonEntries)
      .where(inArray(lessonEntries.recordId, recordIds))
  ).map((row) => row.id);
  await executor
    .delete(schema.dreamerRecordsTable)
    .where(inArray(schema.dreamerRecordsTable.id, recordIds));
  const gone = await deleteEmptyInsights(executor, insightIds);
  if (!params.superseded) await deleteLabels(executor, "insight", gone);
  if (params.superseded || lessonIds.length === 0) return;
  const lessons = schema.dreamerLessonsTable;
  await executor
    .delete(lessons)
    .where(
      and(
        inArray(lessons.id, lessonIds),
        sql`not exists (select 1 from ${lessonEntries} e where e.lesson_id = ${lessons.id})`,
      ),
    );
}

async function deleteEmptyInsights(
  executor: Executor,
  insightIds: string[],
): Promise<string[]> {
  if (insightIds.length === 0) return [];
  const insights = schema.dreamerInsightsTable;
  const gone = await executor
    .delete(insights)
    .where(
      and(
        inArray(insights.id, insightIds),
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
        inArray(labels.targetId, targetIds),
      ),
    );
}

/**
 * Drop the citations (`cites` names a person, and maybe one of their pieces)
 * from the snapshots of the proposals (`p`) `where` keeps; a proposal left
 * with none is deleted with its labels.
 */
async function stripCitations(
  executor: Executor,
  params: { where: SQL; cites: { userId: string; pieceKey?: string } },
): Promise<void> {
  const { userId, pieceKey } = params.cites;
  const matches = (element: SQL) =>
    pieceKey === undefined
      ? sql`${element} ->> 'userId' = ${userId}`
      : sql`(${element} ->> 'userId' = ${userId} and ${element} ->> 'pieceKey' = ${pieceKey})`;
  const cited =
    pieceKey === undefined
      ? sql`jsonb_build_array(jsonb_build_object('userId', ${userId}::text))`
      : sql`jsonb_build_array(jsonb_build_object('userId', ${userId}::text, 'pieceKey', ${pieceKey}::text))`;
  const changed = await executor.execute<{ id: string; empty: boolean }>(sql`
    update dreamer_proposals p
    set citations = coalesce((
      select jsonb_agg(c.e order by c.n)
      from jsonb_array_elements(p.citations) with ordinality as c(e, n)
      where not ${matches(sql`c.e`)}
    ), '[]'::jsonb)
    where jsonb_typeof(p.citations) = 'array'
      and p.citations @> ${cited}
      and ${params.where}
    returning p.id, p.citations = '[]'::jsonb as empty`);
  const emptied = changed.rows.filter((row) => row.empty).map((row) => row.id);
  if (emptied.length === 0) return;
  await deleteUncitedProposals(
    executor,
    sql`p.id = any(${sql.param(emptied)}::uuid[])`,
  );
}

/**
 * Drop the pieces from the labels (`l`) `where` keeps; a label left with
 * none carries nothing and is deleted.
 */
async function stripLabelPieces(
  executor: Executor,
  params: { where: SQL; pieceKeys: string[] },
): Promise<void> {
  if (params.pieceKeys.length === 0) return;
  const keys = sql`${sql.param(params.pieceKeys)}::text[]`;
  const changed = await executor.execute<{ id: string; empty: boolean }>(sql`
    update dreamer_labels l
    set piece_keys = l.piece_keys - ${keys}
    where jsonb_typeof(l.piece_keys) = 'array'
      and l.piece_keys ?| ${keys}
      and ${params.where}
    returning l.id, l.piece_keys = '[]'::jsonb as empty`);
  const emptied = changed.rows.filter((row) => row.empty).map((row) => row.id);
  if (emptied.length === 0) return;
  await executor
    .delete(schema.dreamerLabelsTable)
    .where(inArray(schema.dreamerLabelsTable.id, emptied));
}

/**
 * An unfinished run whose state quotes one of the records loses its state
 * and its claim: its worker can no longer save over it, and the run starts
 * again from its records (see `DreamerRunModel.claim`). Its state is the
 * core's, which holds the entries' text inside, so it is dropped whole
 * rather than in slices. A finished run keeps only entry keys.
 */
async function scrubRuns(
  executor: Executor,
  recordIds: string[],
): Promise<void> {
  if (recordIds.length === 0) return;
  await executor.execute(sql`
    update dreamer_runs r
    set state = null, claim_token = null
    where r.status <> 'done'
      and r.state is not null
      and exists (
        select 1 from unnest(${sql.param(recordIds)}::text[]) q(id)
        where position(q.id in r.state::text) > 0
      )`);
}
