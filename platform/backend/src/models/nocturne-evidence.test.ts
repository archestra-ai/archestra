import { and, eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import {
  changeDecision,
  citation as cite,
  claimedRun,
  finishedProposal,
  minedRecord,
  publishOver,
  readEvidence,
  runInsight,
} from "@/test/nocturne-evidence";
import { nocturnePromptHash } from "@/test/nocturne-prompt-hash";
import type {
  NocturneCitation,
  NocturnePieceSnapshot,
  NocturnePromptHash,
} from "@/types/nocturne";
import { nocturneEvidence } from "./nocturne-evidence";
import NocturneRecordModel from "./nocturne-record";
import NocturneRunModel from "./nocturne-run";
import { NocturneLostClaim, nocturneTransaction } from "./nocturne-write";
import UserModel from "./user";

const NOTHING_TO_DO = { records: 0, snapshots: 0 };

/** The proposal's citations; undefined when it is gone. */
async function citations(proposalId: string) {
  const [row] = await db
    .select({ citations: schema.nocturneProposalsTable.citations })
    .from(schema.nocturneProposalsTable)
    .where(eq(schema.nocturneProposalsTable.id, proposalId));
  return row?.citations;
}

/** A record's columns as stored, for a write past `publish`. */
function rawRecord(row: {
  organizationId: string;
  userId: string;
  sessionId?: string;
  promptHashes?: NocturnePromptHash[];
}) {
  return {
    sessionId: "s9",
    repo: "",
    project: "p",
    day: "2026-12-01",
    title: "t",
    promptsReviewed: 1,
    minerVersion: "v2",
    friction: 0,
    entryIdFloor: { t: 0, p: 0 },
    promptHashes: [],
    ...row,
  };
}

/** Records written past `publish`, as an older worker would. */
function insertRecords(rows: Parameters<typeof rawRecord>[0][]) {
  return nocturneTransaction((tx) =>
    tx
      .insert(schema.nocturneRecordsTable)
      .values(rows.map(rawRecord))
      .returning(),
  );
}

describe("nocturne evidence reconcile", () => {
  test("a record that holds a withdrawn prompt under another name is retracted", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    // An older worker wrote the merged cut after the second piece's tombstone.
    await db.insert(schema.nocturneTombstonesTable).values({
      organizationId,
      userId,
      pieceKey: "s1-c1",
      reason: "deleted",
      promptHashes: [prompt(3)],
    });
    await insertRecords([
      {
        organizationId,
        userId,
        sessionId: "s1",
        promptHashes: [prompt(0), prompt(3)],
      },
      {
        organizationId,
        userId,
        sessionId: "s2",
        promptHashes: [
          nocturnePromptHash({ sessionId: "s2", position: 3, text: "p" }),
        ],
      },
    ]);

    expect((await nocturneEvidence.reconcile(organizationId)).records).toBe(1);
    expect(
      await db
        .select({ sessionId: schema.nocturneRecordsTable.sessionId })
        .from(schema.nocturneRecordsTable),
    ).toEqual([{ sessionId: "s2" }]);
  });

  test("a record written again under a tombstone that withdraws its whole session is retracted, once", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    // Its prompts unknown, the tombstone withdraws every cut of `s1`.
    await db.insert(schema.nocturneTombstonesTable).values({
      organizationId,
      userId,
      pieceKey: "s1-c2",
      reason: "deleted",
      promptHashes: null,
    });
    await insertRecords([
      {
        organizationId,
        userId,
        sessionId: "s1-c2",
        promptHashes: [prompt(5)],
      },
    ]);

    expect(await nocturneEvidence.reconcile(organizationId)).toEqual({
      ...NOTHING_TO_DO,
      records: 1,
    });
    expect(await nocturneEvidence.reconcile(organizationId)).toEqual(
      NOTHING_TO_DO,
    );
  });
});

/** Prompt `position` of session `s1`. */
function prompt(position: number) {
  return nocturnePromptHash({ sessionId: "s1", position, text: "p" });
}

describe("nocturne evidence write guard and delete trigger", () => {
  const where = (organizationId: string) =>
    and(
      eq(schema.nocturneRecordsTable.organizationId, organizationId),
      eq(schema.nocturneRecordsTable.sessionId, "s9"),
    );
  const storedTombstones = (organizationId: string) =>
    db
      .select({
        pieceKey: schema.nocturneTombstonesTable.pieceKey,
        reason: schema.nocturneTombstonesTable.reason,
        promptHashes: schema.nocturneTombstonesTable.promptHashes,
        direct: schema.nocturneTombstonesTable.direct,
      })
      .from(schema.nocturneTombstonesTable)
      .where(eq(schema.nocturneTombstonesTable.organizationId, organizationId));
  /** Postgres's refusal, as the guard raises it. */
  const refused = { cause: { code: "55000" } };

  test("a write outside a v2 transaction is refused, as an older version's would be, while the person's deletion still cascades", async ({
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const values = rawRecord({ organizationId: org.id, userId: user.id });
    await expect(
      db.insert(schema.nocturneRecordsTable).values(values),
    ).rejects.toMatchObject(refused);
    const [record] = await insertRecords([values]);
    await expect(
      db.delete(schema.nocturneRecordsTable).where(where(org.id)),
    ).rejects.toMatchObject(refused);
    await expect(
      db
        .update(schema.nocturneRecordsTable)
        .set({ title: "v1" })
        .where(where(org.id)),
    ).rejects.toMatchObject(refused);
    const [insight] = await db
      .insert(schema.nocturneInsightsTable)
      .values({ organizationId: org.id, what: "w", kind: "problem" })
      .returning();
    const entry = { insightId: insight.id, recordId: record.id, entryId: "t0" };
    await expect(
      db.insert(schema.nocturneInsightEntriesTable).values(entry),
    ).rejects.toMatchObject(refused);
    await nocturneTransaction((tx) =>
      tx.insert(schema.nocturneInsightEntriesTable).values(entry).returning(),
    );

    await db.delete(schema.usersTable).where(eq(schema.usersTable.id, user.id));

    expect(
      await db.select().from(schema.nocturneRecordsTable).where(where(org.id)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(schema.nocturneInsightEntriesTable)
        .where(eq(schema.nocturneInsightEntriesTable.insightId, insight.id)),
    ).toEqual([]);
    expect(await storedTombstones(org.id)).toEqual([]);

    const other = await makeUser();
    await insertRecords([{ organizationId: org.id, userId: other.id }]);
    await db
      .delete(schema.organizationsTable)
      .where(eq(schema.organizationsTable.id, org.id));
    expect(await storedTombstones(org.id)).toEqual([]);
  });

  test("a direct delete tombstones its piece as taken back, its prompts merged into the tombstone it had", async ({
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await db.insert(schema.nocturneTombstonesTable).values({
      organizationId: org.id,
      userId: user.id,
      pieceKey: "s9",
      reason: "skipped",
      promptHashes: [prompt(2)],
    });
    await insertRecords([
      { organizationId: org.id, userId: user.id, promptHashes: [prompt(1)] },
    ]);

    await nocturneTransaction((tx) =>
      tx.delete(schema.nocturneRecordsTable).where(where(org.id)),
    );

    expect(await storedTombstones(org.id)).toEqual([
      {
        pieceKey: "s9",
        reason: "skipped",
        promptHashes: [prompt(1), prompt(2)].sort(),
        direct: true,
      },
    ]);
  });

  test("a direct delete clears the no-change of an insight it takes entries from: the reason may quote them", async ({
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const [record] = await insertRecords([
      { organizationId: org.id, userId: user.id },
    ]);
    const [insight] = await db
      .insert(schema.nocturneInsightsTable)
      .values({
        organizationId: org.id,
        what: "w",
        kind: "problem",
        noChange: {
          reason: "it said so",
          category: null,
          runId: crypto.randomUUID(),
        },
      })
      .returning();
    await nocturneTransaction((tx) =>
      tx
        .insert(schema.nocturneInsightEntriesTable)
        .values({ insightId: insight.id, recordId: record.id, entryId: "t0" })
        .returning(),
    );

    await nocturneTransaction((tx) =>
      tx.delete(schema.nocturneRecordsTable).where(where(org.id)),
    );

    const [after] = await db
      .select({ noChange: schema.nocturneInsightsTable.noChange })
      .from(schema.nocturneInsightsTable)
      .where(eq(schema.nocturneInsightsTable.id, insight.id));
    expect(after).toEqual({ noChange: null });
  });

  test("a delete the evidence boundary accounts for leaves no tombstone", async ({
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await insertRecords([{ organizationId: org.id, userId: user.id }]);
    await nocturneTransaction(async (tx) => {
      await tx.execute(sql`select set_config('dreamer.accounted', 'on', true)`);
      await tx.delete(schema.nocturneRecordsTable).where(where(org.id));
    });

    expect(await storedTombstones(org.id)).toEqual([]);
  });

  test("a piece taken back directly stays withdrawn when its session is cut anew and its prompts hash apart", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const piece = { organizationId, userId, pieceKey: "s1" };
    await publishOver({
      piece,
      record: minedRecord({ promptHashes: [prompt(0), prompt(1)] }),
    });
    await nocturneTransaction((tx) =>
      tx
        .delete(schema.nocturneRecordsTable)
        .where(eq(schema.nocturneRecordsTable.organizationId, organizationId)),
    );

    // The same key, its prompts hashing to others: still withdrawn.
    expect(
      await publishOver({
        piece,
        record: minedRecord({ promptHashes: [prompt(7), prompt(8)] }),
      }),
    ).toBe("tombstoned");

    expect(
      await db
        .select()
        .from(schema.nocturneRecordsTable)
        .where(eq(schema.nocturneRecordsTable.organizationId, organizationId)),
    ).toEqual([]);
  });
});

describe("nocturneEvidence", () => {
  const task = (id: string, did: string) => ({
    id,
    did,
    skill: null,
    steps: "",
  });
  const publish = (
    piece: { organizationId: string; userId: string; pieceKey: string },
    tasks: ReturnType<typeof task>[],
  ) => publishOver({ piece, record: minedRecord({ tasks }) });
  /** A Miner's record of the prompts. */
  const cut = (promptHashes: ReturnType<typeof prompt>[]) => ({
    record: minedRecord({ promptsReviewed: promptHashes.length, promptHashes }),
  });
  const tombstones = () =>
    db
      .select({
        pieceKey: schema.nocturneTombstonesTable.pieceKey,
        promptHashes: schema.nocturneTombstonesTable.promptHashes,
      })
      .from(schema.nocturneTombstonesTable)
      .orderBy(schema.nocturneTombstonesTable.pieceKey);
  const storedTasks = async () =>
    (await db.select().from(schema.nocturneRecordsTable))[0].tasks.map(
      ({ id, did }) => ({ id, did }),
    );
  const proposal = async (
    organizationId: string,
    citations: NocturneCitation[],
  ) => (await finishedProposal({ organizationId, citations })).proposalId;
  /** An insight's label over `pieces`. */
  const label = (
    organizationId: string,
    pieces: NocturnePieceSnapshot[],
    target: { targetType: "insight" | "proposal"; targetId: string } = {
      targetType: "insight",
      targetId: crypto.randomUUID(),
    },
  ) => ({
    organizationId,
    ...target,
    label: "bad" as const,
    feedback: "no",
    pieces,
  });
  const labelPieces = () =>
    db
      .select({ pieces: schema.nocturneLabelsTable.pieces })
      .from(schema.nocturneLabelsTable);

  test("an entry id is never given twice in a record, and a changed entry leaves its insights", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const piece = { organizationId, userId, pieceKey: "s1" };
    await publish(piece, [task("t0", "a"), task("t1", "b"), task("t2", "c")]);
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    const [insight] = await db
      .insert(schema.nocturneInsightsTable)
      .values({ organizationId, what: "w", kind: "problem" })
      .returning();
    await nocturneTransaction((tx) =>
      tx
        .insert(schema.nocturneInsightEntriesTable)
        .values(
          ["t0", "t1", "t2"].map((entryId) => ({
            insightId: insight.id,
            recordId: record.id,
            entryId,
          })),
        )
        .returning(),
    );

    // Re-mined: t1 now says something else, t2 is gone.
    await publish(piece, [task("t0", "a"), task("t1", "b, again")]);
    expect(await storedTasks()).toEqual([
      { id: "t0", did: "a" },
      { id: "t3", did: "b, again" },
    ]);
    expect(
      await db
        .select({ entryId: schema.nocturneInsightEntriesTable.entryId })
        .from(schema.nocturneInsightEntriesTable),
    ).toEqual([{ entryId: "t0" }]);

    // The miner's own ids again, and one new task: nothing gets t1 or t2.
    await publish(piece, [
      task("t0", "a"),
      task("t1", "b, again"),
      task("t2", "d"),
    ]);
    expect(await storedTasks()).toEqual([
      { id: "t0", did: "a" },
      { id: "t3", did: "b, again" },
      { id: "t4", did: "d" },
    ]);
  });

  test("a publication over a piece that changed since it was read writes nothing", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const piece = { organizationId, userId, pieceKey: "s1" };
    await publish(piece, [task("t0", "a")]);
    const read = await nocturneEvidence.read({ piece, promptHashes: null });
    // An identical resend keeps the version; another content does not.
    await publish(piece, [task("t0", "a")]);
    expect(
      (await nocturneEvidence.read({ piece, promptHashes: null })).version,
    ).toBe(read.version);
    await publish(piece, [task("t0", "b")]);

    const outcome = await nocturneEvidence.publish({
      piece,
      version: read.version,
      record: minedRecord({ tasks: [task("t0", "stale")] }),
    });

    expect(outcome).toBe("stale");
    expect(await storedTasks()).toEqual([{ id: "t1", did: "b" }]);
  });

  test("evidence moved to another repo or day is another version", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const piece = { organizationId, userId, pieceKey: "s1" };
    const read = () => nocturneEvidence.read({ piece, promptHashes: null });
    const record = minedRecord();
    await publishOver({ piece, record });
    const first = (await read()).version;

    await publishOver({
      piece,
      record: { ...record, day: "2026-12-02" },
    });
    const second = (await read()).version;
    await publishOver({
      piece,
      record: { ...record, day: "2026-12-02", repo: "git@github.com:acme/web" },
    });

    expect(new Set([first, second, (await read()).version]).size).toBe(3);
  });

  test("a resend that drops an entry's prompts keeps its id but is another version", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const piece = { organizationId, userId, pieceKey: "s1" };
    const read = () => nocturneEvidence.read({ piece, promptHashes: null });
    const { record } = cut([prompt(0), prompt(1)]);
    await publishOver({
      piece,
      record: {
        ...record,
        tasks: [{ ...task("t0", "a"), promptHashes: [prompt(1), prompt(0)] }],
      },
    });
    const attributed = await read();
    // The same text, prompts listed in another order: the same evidence.
    await publishOver({
      piece,
      record: {
        ...record,
        tasks: [{ ...task("t0", "a"), promptHashes: [prompt(0), prompt(1)] }],
      },
    });
    expect((await read()).version).toBe(attributed.version);

    // A CLI resend of the same text without prompts.
    await publish(piece, [task("t0", "a")]);

    expect(await storedTasks()).toEqual([{ id: "t0", did: "a" }]);
    expect((await read()).version).not.toBe(attributed.version);
    expect(
      await nocturneEvidence.publish({
        piece,
        version: attributed.version,
        record: {
          ...record,
          tasks: [{ ...task("t0", "a"), promptHashes: [prompt(0)] }],
        },
      }),
    ).toBe("stale");
  });

  test("a retraction withdraws every prompt its record and its caller know, and takes each record that holds one", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const other = (await makeUser()).id;
    const piece = (pieceKey: string) => ({ organizationId, userId, pieceKey });
    // The first cut, then the whole session cut as one piece.
    await publishOver({
      piece: piece("s1-c1"),
      ...cut([prompt(3), prompt(4)]),
    });
    await publishOver({
      piece: piece("s1"),
      ...cut([0, 1, 2, 3, 4, 5].map(prompt)),
    });
    // Another person's record of the same prompts is theirs.
    await publishOver({
      piece: { organizationId, userId: other, pieceKey: "s1" },
      ...cut([prompt(3)]),
    });
    const cited = await proposal(organizationId, [cite(userId, "s1")]);

    // The piece grew by a prompt its record never held.
    await nocturneEvidence.retract({
      ...piece("s1-c1"),
      reason: "skipped",
      promptHashes: [prompt(3), prompt(4), prompt(5)],
    });

    expect(
      await db
        .select({
          userId: schema.nocturneRecordsTable.userId,
          sessionId: schema.nocturneRecordsTable.sessionId,
        })
        .from(schema.nocturneRecordsTable),
    ).toEqual([{ userId: other, sessionId: "s1" }]);
    expect(await tombstones()).toEqual([
      {
        pieceKey: "s1",
        promptHashes: [prompt(3), prompt(4), prompt(5)].sort(),
      },
      {
        pieceKey: "s1-c1",
        promptHashes: [prompt(3), prompt(4), prompt(5)].sort(),
      },
    ]);
    expect(await citations(cited)).toBeUndefined();

    // A piece cut anew around them: only the one that holds none stands.
    expect(
      await publishOver({
        piece: piece("s1-c2"),
        ...cut([prompt(5), prompt(6)]),
      }),
    ).toBe("tombstoned");
    expect(
      await publishOver({
        piece: piece("s1-c3"),
        ...cut([prompt(0), prompt(1)]),
      }),
    ).toBe("created");

    // A later retraction adds to what the tombstone withdrew.
    await nocturneEvidence.retract({
      ...piece("s1-c1"),
      reason: "deleted",
      promptHashes: [prompt(7)],
    });
    expect((await tombstones())[1].promptHashes).toEqual(
      [prompt(3), prompt(4), prompt(5), prompt(7)].sort(),
    );
  });

  test("a tombstone whose prompts are unknown stays so, and withdraws its session's every cut from the Miner", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const piece = (pieceKey: string) => ({ organizationId, userId, pieceKey });
    await db.insert(schema.nocturneTombstonesTable).values({
      ...piece("s1-c1"),
      reason: "deleted",
    });

    await nocturneEvidence.retract({
      ...piece("s1-c1"),
      reason: "skipped",
      promptHashes: [prompt(3)],
    });

    expect(await tombstones()).toEqual([
      { pieceKey: "s1-c1", promptHashes: null },
    ]);
    for (const pieceKey of ["s1", "s1-c2"]) {
      expect(
        await nocturneEvidence.read({
          piece: piece(pieceKey),
          promptHashes: [prompt(0)],
        }),
      ).toMatchObject({ tombstoned: true });
    }
    // Nor a CLI's record, which names no prompts: it may hold one.
    expect(
      await nocturneEvidence.read({ piece: piece("s1"), promptHashes: null }),
    ).toMatchObject({ tombstoned: true });
    // Another session of the person's is not withdrawn.
    expect(
      await nocturneEvidence.read({ piece: piece("s2"), promptHashes: null }),
    ).toMatchObject({ tombstoned: false });
  });

  test("a run's done state is told which records it read still stood when it published", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const piece = (pieceKey: string) => ({ organizationId, userId, pieceKey });
    await publish(piece("s1"), [task("t0", "a")]);
    await publish(piece("s2"), [task("t0", "b")]);
    const { records, evidence } = await readEvidence([
      piece("s1"),
      piece("s2"),
    ]);
    const lease = await claimedRun(organizationId);
    // The second record changes after the run read it.
    await publish(piece("s2"), [task("t0", "b, again")]);

    await NocturneRunModel.saveOutput({
      lease,
      organizationId,
      evidence,
      insights: [],
      decisions: [],
      state: (standing) => ({ stage: "done", seen: [...standing] }),
    });
    const [done] = await db
      .select({ state: schema.nocturneRunsTable.state })
      .from(schema.nocturneRunsTable)
      .where(eq(schema.nocturneRunsTable.id, lease.id));
    expect(done.state).toEqual({ stage: "done", seen: [records.s1] });
  });

  describe("a retraction against an unfinished run", () => {
    const runRow = async (id: string) =>
      (
        await db
          .select()
          .from(schema.nocturneRunsTable)
          .where(eq(schema.nocturneRunsTable.id, id))
      )[0];

    test("retracting a piece an unfinished run quotes drops the run's state and claim: its worker saves nothing more, and learns it lost the run", async ({
      makeOrganization,
      makeUser,
    }) => {
      const organizationId = (await makeOrganization()).id;
      const userId = (await makeUser()).id;
      const piece = { organizationId, userId, pieceKey: "s1" };
      await publish(piece, [task("t0", "a")]);
      const [record] = await db.select().from(schema.nocturneRecordsTable);
      const lease = await claimedRun(organizationId);
      const quoting = {
        ...lease,
        state: {
          stage: "grouper" as const,
          refs: { "s1:t0": { recordId: record.id, entryId: "t0" } },
          grouper: "a",
        },
        records: [record.id],
      };
      await NocturneRunModel.saveState(quoting);

      await nocturneEvidence.retract({ ...piece, reason: "deleted" });

      expect(await runRow(lease.id)).toMatchObject({
        status: "running",
        state: null,
        claimToken: null,
      });
      await expect(NocturneRunModel.saveState(quoting)).rejects.toBeInstanceOf(
        NocturneLostClaim,
      );
      expect((await runRow(lease.id)).state).toBeNull();
    });

    test("a state that read a record retracted before its first save is not kept: the run loses its claim", async ({
      makeOrganization,
      makeUser,
    }) => {
      const organizationId = (await makeOrganization()).id;
      const userId = (await makeUser()).id;
      const piece = { organizationId, userId, pieceKey: "s1" };
      await publish(piece, [task("t0", "a")]);
      const [record] = await db.select().from(schema.nocturneRecordsTable);
      const lease = await claimedRun(organizationId);
      // Read before the retraction; the state holds nothing durable yet, so
      // the retraction finds no run to scrub.
      const loaded = {
        stage: "grouper" as const,
        entries: [{ id: "s1:t0", text: "a" }],
      };

      await nocturneEvidence.retract({ ...piece, reason: "deleted" });

      await expect(
        NocturneRunModel.saveState({
          ...lease,
          state: loaded,
          records: [record.id],
        }),
      ).rejects.toBeInstanceOf(NocturneLostClaim);
      expect(await runRow(lease.id)).toMatchObject({
        status: "running",
        state: null,
        claimToken: null,
      });
    });
  });

  test("a retraction takes the person's pieces of the session's superseded cuts that may hold its prompts out of every snapshot and label", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const alice = (await makeUser()).id;
    const bob = (await makeUser()).id;
    const piece = (pieceKey: string) => ({
      organizationId,
      userId: alice,
      pieceKey,
    });
    const hers = (
      pieceKey: string,
      promptHashes: NocturnePromptHash[] | null,
    ): NocturneCitation => ({ ...cite(alice, pieceKey), promptHashes });
    await publishOver({
      piece: piece("s1-c1"),
      ...cut([prompt(3), prompt(4)]),
    });
    // Alice's and Bob's: the team's while both stand.
    const recut = await proposal(organizationId, [
      hers("s1-c1", [prompt(3), prompt(4)]),
      cite(bob, "b1"),
    ]);
    // A cut that holds none of the prompts withdrawn stays.
    const apart = await proposal(organizationId, [
      hers("s1-c2", [prompt(9)]),
      cite(bob, "b1"),
    ]);
    // A cut whose prompts are unknown may hold them.
    const legacy = await proposal(organizationId, [
      hers("s1-c3", null),
      cite(bob, "b1"),
    ]);
    await db.insert(schema.nocturneLabelsTable).values(
      label(organizationId, [
        { userId: alice, pieceKey: "s1-c1", promptHashes: [prompt(3)] },
        { userId: bob, pieceKey: "b1", promptHashes: null },
      ]),
    );
    // The session is cut anew as one piece: the first cut's record goes,
    // and what cites it stays as written.
    await nocturneEvidence.supersede({ pieces: [piece("s1-c1")] });
    await publishOver({
      piece: piece("s1"),
      ...cut([0, 1, 2, 3, 4].map(prompt)),
    });

    await nocturneEvidence.retract({ ...piece("s1"), reason: "deleted" });

    expect(await citations(recut)).toEqual([cite(bob, "b1")]);
    expect(await citations(apart)).toEqual([
      hers("s1-c2", [prompt(9)]),
      cite(bob, "b1"),
    ]);
    expect(await citations(legacy)).toEqual([cite(bob, "b1")]);
    expect(await labelPieces()).toEqual([
      { pieces: [{ userId: bob, pieceKey: "b1", promptHashes: null }] },
    ]);
  });

  test("retracting a piece again after its record went keeps what the first retraction withdrew", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const piece = (pieceKey: string) => ({ organizationId, userId, pieceKey });
    await publishOver({
      piece: piece("s1-c1"),
      ...cut([prompt(3)]),
    });
    await publishOver({
      piece: piece("s1-c2"),
      ...cut([prompt(4)]),
    });

    // A double click: the second finds no record.
    await nocturneEvidence.retract({ ...piece("s1-c1"), reason: "deleted" });
    await nocturneEvidence.retract({ ...piece("s1-c1"), reason: "deleted" });

    expect(await tombstones()).toEqual([
      { pieceKey: "s1-c1", promptHashes: [prompt(3)] },
    ]);
    expect(
      await db
        .select({ sessionId: schema.nocturneRecordsTable.sessionId })
        .from(schema.nocturneRecordsTable),
    ).toEqual([{ sessionId: "s1-c2" }]);
    expect(
      await nocturneEvidence.read({
        piece: piece("s1-c3"),
        promptHashes: [prompt(5)],
      }),
    ).toMatchObject({ tombstoned: false });
  });

  describe("a run's publication", () => {
    const savedProposals = () =>
      db
        .select({
          id: schema.nocturneProposalsTable.id,
          target: schema.nocturneProposalsTable.target,
          citations: schema.nocturneProposalsTable.citations,
        })
        .from(schema.nocturneProposalsTable)
        .orderBy(schema.nocturneProposalsTable.createdAt);

    test("a proposal whose cited evidence changed before publication is not kept: its support was measured with it", async ({
      makeOrganization,
      makeUser,
    }) => {
      const organizationId = (await makeOrganization()).id;
      const userId = (await makeUser()).id;
      const piece = (pieceKey: string) => ({
        organizationId,
        userId,
        pieceKey,
      });
      await publish(piece("s1"), [task("t0", "a")]);
      await publish(piece("s2"), [task("t0", "b")]);
      const { records, evidence } = await readEvidence([
        piece("s1"),
        piece("s2"),
      ]);
      const lease = await claimedRun(organizationId);
      // The second record changes after the run routed its proposals.
      await publish(piece("s2"), [task("t0", "b, again")]);
      const proposalOf = (target: string, sessionIds: string[]) =>
        changeDecision({
          target,
          citations: sessionIds.map((sessionId) => ({
            ...cite(userId, sessionId),
            recordId: records[sessionId],
          })),
          insightIds: [],
        });

      await NocturneRunModel.saveOutput({
        lease,
        organizationId,
        evidence,
        insights: [],
        decisions: [
          proposalOf("BOTH.md", ["s1", "s2"]),
          proposalOf("ONE.md", ["s1"]),
        ],
        state: () => ({ stage: "done" }),
      });

      expect((await savedProposals()).map(({ target }) => target)).toEqual([
        "ONE.md",
      ]);
    });

    test("a proposal that lost a citation to a retraction is skipped; the others keep their order, prompts and links", async ({
      makeOrganization,
      makeUser,
    }) => {
      const organizationId = (await makeOrganization()).id;
      const userId = (await makeUser()).id;
      const piece = (pieceKey: string) => ({
        organizationId,
        userId,
        pieceKey,
      });
      await publishOver({
        piece: piece("s1"),
        ...cut([prompt(0), prompt(1)]),
      });
      for (const sessionId of ["s2", "s3", "s4"]) {
        await publish(piece(sessionId), [task("t0", sessionId)]);
      }
      const { records, evidence } = await readEvidence(
        ["s1", "s2", "s3", "s4"].map(piece),
      );
      const lease = await claimedRun(organizationId);
      await nocturneEvidence.retract({ ...piece("s2"), reason: "deleted" });

      const entries = (sessionIds: string[]) =>
        sessionIds.map((sessionId) => ({
          recordId: records[sessionId],
          entryId: "t0",
        }));
      const proposalOf = (
        target: string,
        sessionIds: string[],
        insightId: string,
      ) =>
        changeDecision({
          target,
          citations: sessionIds.map((sessionId) => ({
            ...cite(userId, sessionId),
            recordId: records[sessionId],
          })),
          insightIds: [insightId],
        });
      const first = runInsight({ entries: entries(["s1"]) });
      const second = runInsight({ entries: entries(["s2", "s3", "s4"]) });

      await NocturneRunModel.saveOutput({
        lease,
        organizationId,
        evidence,
        insights: [first, second],
        decisions: [
          proposalOf("LOST-ONE.md", ["s2", "s3"], second.id),
          proposalOf("KEPT-1.md", ["s1", "s3"], first.id),
          proposalOf("LOST-ALL.md", ["s2"], second.id),
          proposalOf("KEPT-3.md", ["s4"], second.id),
        ],
        state: () => ({ stage: "done" }),
      });

      const proposals = await savedProposals();
      expect(
        proposals.map(({ target, citations }) => ({ target, citations })),
      ).toEqual([
        {
          target: "KEPT-1.md",
          citations: [
            { ...cite(userId, "s1"), promptHashes: [prompt(0), prompt(1)] },
            { ...cite(userId, "s3"), promptHashes: [] },
          ],
        },
        {
          target: "KEPT-3.md",
          citations: [{ ...cite(userId, "s4"), promptHashes: [] }],
        },
      ]);
      // The withdrawn record's entry leaves the insight; the rest stay.
      expect(
        (
          await db
            .select({ recordId: schema.nocturneInsightEntriesTable.recordId })
            .from(schema.nocturneInsightEntriesTable)
            .where(eq(schema.nocturneInsightEntriesTable.insightId, second.id))
        )
          .map((row) => row.recordId)
          .sort(),
      ).toEqual([records.s3, records.s4].sort());
      const [run] = await db
        .select({ status: schema.nocturneRunsTable.status })
        .from(schema.nocturneRunsTable)
        .where(eq(schema.nocturneRunsTable.id, lease.id));
      expect(run.status).toBe("done");

      // Only the kept proposals are linked to the insights they came from.
      const [kept1, kept3] = proposals;
      expect(
        (
          await db
            .select({
              proposalId: schema.nocturneProposalInsightsTable.proposalId,
              insightId: schema.nocturneProposalInsightsTable.insightId,
            })
            .from(schema.nocturneProposalInsightsTable)
        )
          .map(({ proposalId, insightId }) => [proposalId, insightId])
          .sort(),
      ).toEqual(
        [
          [kept1.id, first.id],
          [kept3.id, second.id],
        ].sort(),
      );
    });
  });

  describe("an insight's no-change", () => {
    const EARLIER = { reason: "Already in CLAUDE.md", category: null };

    /** An insight of an earlier run, which made no change for it. */
    const insightOf = async (params: {
      organizationId: string;
      runId: string;
      entries: Array<{ recordId: string; entryId: string }>;
    }) => {
      const [row] = await db
        .insert(schema.nocturneInsightsTable)
        .values({
          organizationId: params.organizationId,
          what: "w",
          kind: "problem",
          noChange: { ...EARLIER, runId: params.runId },
          createdRunId: params.runId,
        })
        .returning({ id: schema.nocturneInsightsTable.id });
      await nocturneTransaction((tx) =>
        tx
          .insert(schema.nocturneInsightEntriesTable)
          .values(
            params.entries.map((entry) => ({ ...entry, insightId: row.id })),
          )
          .returning(),
      );
      return row.id;
    };
    const noChangeOf = async (insightId: string) => {
      const [row] = await db
        .select({ noChange: schema.nocturneInsightsTable.noChange })
        .from(schema.nocturneInsightsTable)
        .where(eq(schema.nocturneInsightsTable.id, insightId));
      return row?.noChange;
    };

    test("an insight that loses an entry to a changed record loses its no-change and keeps the rest; the others keep theirs", async ({
      makeOrganization,
      makeUser,
    }) => {
      const organizationId = (await makeOrganization()).id;
      const userId = (await makeUser()).id;
      const piece = (pieceKey: string) => ({
        organizationId,
        userId,
        pieceKey,
      });
      await publish(piece("s1"), [task("t0", "a"), task("t1", "b")]);
      await publish(piece("s2"), [task("t0", "c")]);
      const { records } = await readEvidence([piece("s1"), piece("s2")]);
      const { id: runId } = await claimedRun(organizationId);
      const losing = await insightOf({
        organizationId,
        runId,
        entries: [
          { recordId: records.s1, entryId: "t0" },
          { recordId: records.s1, entryId: "t1" },
        ],
      });
      const untouched = await insightOf({
        organizationId,
        runId,
        entries: [{ recordId: records.s2, entryId: "t0" }],
      });

      await publish(piece("s1"), [task("t0", "a"), task("t1", "b, again")]);

      expect(
        await db
          .select({ entryId: schema.nocturneInsightEntriesTable.entryId })
          .from(schema.nocturneInsightEntriesTable)
          .where(eq(schema.nocturneInsightEntriesTable.insightId, losing)),
      ).toEqual([{ entryId: "t0" }]);
      expect(await noChangeOf(losing)).toBeNull();
      expect(await noChangeOf(untouched)).toEqual({ ...EARLIER, runId });
    });

    test("a run clears the no-change of an insight it adds entries to or proposes from, a proposal it skips too, and its own no-change stands over that", async ({
      makeOrganization,
      makeUser,
    }) => {
      const organizationId = (await makeOrganization()).id;
      const userId = (await makeUser()).id;
      const piece = (pieceKey: string) => ({
        organizationId,
        userId,
        pieceKey,
      });
      for (const sessionId of ["s1", "s2", "s3", "s4"]) {
        await publish(piece(sessionId), [task("t0", sessionId)]);
      }
      const { records, evidence } = await readEvidence(
        ["s1", "s2", "s3", "s4"].map(piece),
      );
      const entry = (sessionId: string) => ({
        recordId: records[sessionId],
        entryId: "t0",
      });
      const { id: earlierRunId } = await claimedRun(organizationId);
      const earlier = (sessionId: string) =>
        insightOf({
          organizationId,
          runId: earlierRunId,
          entries: [entry(sessionId)],
        });
      const ids = {
        gained: await earlier("s1"),
        redecided: await earlier("s1"),
        proposedFrom: await earlier("s3"),
        untouched: await earlier("s3"),
      };
      const lease = await claimedRun(organizationId);
      // The proposal cites s4, which is gone by publication: it is skipped.
      await nocturneEvidence.retract({ ...piece("s4"), reason: "deleted" });
      const kept = (key: keyof typeof ids, sessionIds: string[]) =>
        runInsight({
          id: ids[key],
          existing: true,
          entries: sessionIds.map(entry),
        });

      await NocturneRunModel.saveOutput({
        lease,
        organizationId,
        evidence,
        insights: [
          kept("gained", ["s1", "s2"]),
          kept("redecided", ["s1", "s2"]),
          kept("proposedFrom", ["s3"]),
          kept("untouched", ["s3"]),
        ],
        decisions: [
          changeDecision({
            target: "CLAUDE.md",
            citations: [{ ...cite(userId, "s4"), recordId: records.s4 }],
            insightIds: [ids.proposedFrom],
          }),
          {
            kind: "no_change",
            insightId: ids.redecided,
            reason: "Too rare to act on",
            category: "not_actionable",
          },
        ],
        state: () => ({ stage: "done" }),
      });

      expect(await db.select().from(schema.nocturneProposalsTable)).toEqual([]);
      expect(await noChangeOf(ids.gained)).toBeNull();
      expect(await noChangeOf(ids.redecided)).toEqual({
        reason: "Too rare to act on",
        category: "not_actionable",
        runId: lease.id,
      });
      expect(await noChangeOf(ids.proposedFrom)).toBeNull();
      expect(await noChangeOf(ids.untouched)).toEqual({
        ...EARLIER,
        runId: earlierRunId,
      });
    });
  });

  test("a delete that bypassed retraction leaves no snapshot piece of the session: the run-start reconcile strips them, and writes no other row", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const alice = (await makeUser()).id;
    const bob = (await makeUser()).id;
    const piece = (pieceKey: string) => ({
      organizationId,
      userId: alice,
      pieceKey,
    });
    // A cut superseded since by the merged one, cited as it was.
    const superseded = await proposal(organizationId, [
      { ...cite(alice, "s1-c1"), promptHashes: [prompt(3)] },
      cite(bob, "b1"),
    ]);
    const unrelated = await proposal(organizationId, [
      {
        ...cite(alice, "a9"),
        promptHashes: [
          nocturnePromptHash({ sessionId: "a9", position: 0, text: "p" }),
        ],
      },
      cite(bob, "b1"),
    ]);
    await db.insert(schema.nocturneLabelsTable).values(
      label(organizationId, [
        { userId: alice, pieceKey: "s1-c1", promptHashes: [prompt(3)] },
        { userId: bob, pieceKey: "b1", promptHashes: null },
      ]),
    );
    await publishOver({
      piece: piece("s1"),
      ...cut([0, 1, 2, 3].map(prompt)),
    });
    // The merged record is deleted directly, past the evidence boundary.
    await nocturneTransaction((tx) =>
      tx
        .delete(schema.nocturneRecordsTable)
        .where(eq(schema.nocturneRecordsTable.sessionId, "s1")),
    );
    const version = async (id: string) =>
      (
        await db.execute<{ v: string }>(
          sql`select xmin::text as v from dreamer_proposals where id = ${id}`,
        )
      ).rows[0].v;
    const untouched = await version(unrelated);

    expect(await nocturneEvidence.reconcile(organizationId)).toEqual({
      ...NOTHING_TO_DO,
      snapshots: 2,
    });

    expect(await citations(superseded)).toEqual([cite(bob, "b1")]);
    expect(await labelPieces()).toEqual([
      { pieces: [{ userId: bob, pieceKey: "b1", promptHashes: null }] },
    ]);
    expect(await version(unrelated)).toBe(untouched);

    // A retraction of another session of hers writes none of them either.
    await nocturneEvidence.retract({ ...piece("s5"), reason: "deleted" });
    expect(await version(unrelated)).toBe(untouched);
  });

  test("a session's pieces are its own cuts: not another upload named like one, nor a longer name", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const upload = async (sessionId: string) => {
      const [row] = await db
        .insert(schema.codingSessionsTable)
        .values({
          organizationId,
          userId,
          clientId: "claude-code",
          sessionId,
          repo: "git@github.com:Acme/App.git",
          project: "App",
          title: "t",
          files: [],
        })
        .returning({ id: schema.codingSessionsTable.id });
      return row.id;
    };
    const build = await upload("build");
    await upload("build-c1");
    for (const pieceKey of [
      "build",
      "build-c2",
      "build-c1",
      "build-c1-c1",
      "build-client",
      "build-cx",
    ]) {
      await publish({ organizationId, userId, pieceKey }, [task("t0", "a")]);
    }

    expect(
      (
        await nocturneEvidence.vanishedPieces({
          organizationId,
          userId,
          sessionId: "build",
          keep: ["build"],
        })
      ).map(({ pieceKey }) => pieceKey),
    ).toEqual(["build-c2"]);
    expect(
      (
        await NocturneRecordModel.findForJob(organizationId, {
          codingSessionIds: [build],
        })
      )
        .map(({ sessionId }) => sessionId)
        .sort(),
    ).toEqual(["build", "build-c2"]);
  });

  test("deleting a person takes their pieces out of every snapshot and label; a proposal citing only them goes", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const alice = await makeUser();
    const bob = await makeUser();
    await publish({ organizationId, userId: alice.id, pieceKey: "s1" }, [
      task("t0", "a"),
    ]);
    await publish({ organizationId, userId: bob.id, pieceKey: "b1" }, [
      task("t0", "b"),
    ]);
    const both = await proposal(organizationId, [
      cite(alice.id, "s1"),
      cite(bob.id, "b1"),
    ]);
    const hers = await proposal(organizationId, [cite(alice.id, "s1")]);
    const sharedInsight = crypto.randomUUID();
    const bobsInsight = crypto.randomUUID();
    const insight = (targetId: string) => ({
      targetType: "insight" as const,
      targetId,
    });
    await db.insert(schema.nocturneLabelsTable).values([
      label(organizationId, [{ userId: alice.id, pieceKey: "s1" }], {
        targetType: "proposal",
        targetId: hers,
      }),
      label(
        organizationId,
        [
          { userId: bob.id, pieceKey: "b1" },
          { userId: alice.id, pieceKey: "s1" },
        ],
        insight(sharedInsight),
      ),
      label(organizationId, [{ userId: alice.id, pieceKey: "s1" }]),
      // Another person's piece of the same name stays.
      label(
        organizationId,
        [{ userId: bob.id, pieceKey: "s1" }],
        insight(bobsInsight),
      ),
    ]);

    await UserModel.delete(alice.id);

    expect(
      await db
        .select({
          id: schema.nocturneProposalsTable.id,
          citations: schema.nocturneProposalsTable.citations,
        })
        .from(schema.nocturneProposalsTable),
    ).toEqual([{ id: both, citations: [cite(bob.id, "b1")] }]);
    expect(
      await db
        .select({
          targetId: schema.nocturneLabelsTable.targetId,
          pieces: schema.nocturneLabelsTable.pieces,
        })
        .from(schema.nocturneLabelsTable)
        .orderBy(schema.nocturneLabelsTable.targetId),
    ).toEqual(
      [
        {
          targetId: sharedInsight,
          pieces: [{ userId: bob.id, pieceKey: "b1" }],
        },
        { targetId: bobsInsight, pieces: [{ userId: bob.id, pieceKey: "s1" }] },
      ].sort((a, b) => a.targetId.localeCompare(b.targetId)),
    );
  });
});
