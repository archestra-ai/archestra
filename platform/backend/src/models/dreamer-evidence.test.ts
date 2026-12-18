import { and, eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import type {
  DreamerCitation,
  DreamerPieceRef,
  DreamerPromptHash,
} from "@/types/dreamer";
import { dreamerEvidence, dreamerPromptHash } from "./dreamer-evidence";
import DreamerRecordModel from "./dreamer-record";
import DreamerRunModel from "./dreamer-run";
import { DreamerLostClaim, dreamerTransaction } from "./dreamer-write";
import UserModel from "./user";

const NOTHING_TO_DO = {
  tombstonedDeleted: 0,
  tombstonedSkipped: 0,
  recordsRetracted: 0,
  snapshotsStripped: 0,
  labelsBackfilled: 0,
};

/**
 * A v1 organization: Alice's session `s1` has a piece with a record, a piece
 * whose record she deleted, and a piece the Miner skipped as private that
 * still has an earlier record; her session `a2` has a record, and Bob has
 * one. No v1 row knows its prompts, so `s1`'s tombstones withdraw every cut
 * of it. Proposals cite them as a run snapshots them; one insight carries a
 * label.
 */
async function seedV1(fixtures: {
  makeOrganization: () => Promise<{ id: string }>;
  makeUser: () => Promise<{ id: string }>;
}) {
  const org = await fixtures.makeOrganization();
  const alice = await fixtures.makeUser();
  const bob = await fixtures.makeUser();
  const organizationId = org.id;

  await db.insert(schema.dreamerSettingsTable).values({ organizationId });
  await db.insert(schema.codingSessionsTable).values({
    organizationId,
    userId: alice.id,
    clientId: "claude-code",
    sessionId: "s1",
    repo: "git@github.com:Acme/App.git",
    project: "App",
    title: "t",
    files: [],
    minerState: {
      minerVersion: "v1",
      pieces: {
        s1: { checkpoint: null, record: { tasks: [] }, skipped: null },
        "s1-c1": { checkpoint: null, record: { tasks: [] }, skipped: null },
        "s1-c2": { checkpoint: null, record: null, skipped: "private" },
      },
    },
  });
  const record = async (userId: string, sessionId: string) => {
    const [row] = await dreamerTransaction((tx) =>
      tx
        .insert(schema.dreamerRecordsTable)
        .values({
          organizationId,
          userId,
          sessionId,
          repo: "git@github.com:Acme/App.git",
          project: "App",
          day: "2026-12-01",
          title: sessionId,
          promptsReviewed: 3,
          minerVersion: "v1",
        })
        .returning(),
    );
    return row.id;
  };
  const aliceCut = await record(alice.id, "s1");
  const aliceSkipped = await record(alice.id, "s1-c2");
  const aliceKept = await record(alice.id, "a2");
  await record(bob.id, "b1");

  const [run] = await db
    .insert(schema.dreamerRunsTable)
    .values({ organizationId, seq: 1, pipelineVersion: "v1" })
    .returning();
  const runId = run.id;
  const insight = async (entries: { recordId: string; entryId: string }[]) => {
    const [row] = await db
      .insert(schema.dreamerInsightsTable)
      .values({
        organizationId,
        what: "w",
        kind: "problem",
        createdRunId: runId,
      })
      .returning();
    await dreamerTransaction((tx) =>
      tx
        .insert(schema.dreamerInsightEntriesTable)
        .values(entries.map((entry) => ({ insightId: row.id, ...entry })))
        .returning(),
    );
    return row.id;
  };
  const proposal = async (params: {
    insightIds: string[];
    cites: Array<{ userId: string; pieceKey: string }>;
  }) => {
    const [row] = await db
      .insert(schema.dreamerProposalsTable)
      .values({
        organizationId,
        runId,
        changeKind: "rule",
        scope: "team",
        target: "CLAUDE.md",
        body: {},
        sessionsN: 1,
        sessionsM: 1,
        citations: params.cites.map(({ userId, pieceKey }) =>
          v1Citation(userId, pieceKey),
        ),
      })
      .returning();
    await db.insert(schema.dreamerProposalInsightsTable).values(
      params.insightIds.map((insightId) => ({
        proposalId: row.id,
        insightId,
      })),
    );
    return row.id;
  };

  const mixedInsight = await insight([
    { recordId: aliceKept, entryId: "t0" },
    { recordId: aliceSkipped, entryId: "p0" },
  ]);
  const skippedInsight = await insight([
    { recordId: aliceSkipped, entryId: "t0" },
    { recordId: aliceCut, entryId: "t0" },
  ]);
  const proposals = {
    mixed: await proposal({
      insightIds: [mixedInsight],
      cites: [
        { userId: alice.id, pieceKey: "a2" },
        { userId: alice.id, pieceKey: "s1-c2" },
        { userId: bob.id, pieceKey: "b1" },
      ],
    }),
    onlySkipped: await proposal({
      insightIds: [skippedInsight],
      cites: [
        { userId: alice.id, pieceKey: "s1-c2" },
        { userId: alice.id, pieceKey: "s1" },
      ],
    }),
  };
  await db.insert(schema.dreamerLabelsTable).values([
    {
      organizationId,
      targetType: "insight",
      targetId: mixedInsight,
      label: "bad",
      feedback: "vague",
      userId: alice.id,
    },
    {
      organizationId,
      targetType: "proposal",
      targetId: proposals.mixed,
      label: "good",
      userId: alice.id,
    },
  ]);
  return { organizationId, alice, bob, proposals, mixedInsight };
}

type Seeded = Awaited<ReturnType<typeof seedV1>>;

async function tombstones(organizationId: string) {
  const rows = await db
    .select({
      userId: schema.dreamerTombstonesTable.userId,
      pieceKey: schema.dreamerTombstonesTable.pieceKey,
      reason: schema.dreamerTombstonesTable.reason,
    })
    .from(schema.dreamerTombstonesTable)
    .where(eq(schema.dreamerTombstonesTable.organizationId, organizationId));
  return rows.sort((a, b) => a.pieceKey.localeCompare(b.pieceKey));
}

/** The proposal's citations; undefined when it is gone. */
async function citations(proposalId: string) {
  const [row] = await db
    .select({ citations: schema.dreamerProposalsTable.citations })
    .from(schema.dreamerProposalsTable)
    .where(eq(schema.dreamerProposalsTable.id, proposalId));
  return row?.citations;
}

/** A citation of a v1 record of the seed, which knows no prompts. */
function v1Citation(userId: string, pieceKey: string): DreamerCitation {
  return {
    pieceKey,
    userId,
    canonicalRepo: "github.com/acme/app",
    day: "2026-12-01",
    contentHash: null,
    promptHashes: null,
  };
}

/** The proposal left citing nothing is deleted, as a retraction does. */
async function expectReconciled(seeded: Seeded) {
  const { organizationId, alice, bob } = seeded;
  expect(await tombstones(organizationId)).toEqual([
    { userId: alice.id, pieceKey: "s1", reason: "skipped" },
    { userId: alice.id, pieceKey: "s1-c1", reason: "deleted" },
    { userId: alice.id, pieceKey: "s1-c2", reason: "skipped" },
  ]);
  const records = await db
    .select({ sessionId: schema.dreamerRecordsTable.sessionId })
    .from(schema.dreamerRecordsTable)
    .where(eq(schema.dreamerRecordsTable.organizationId, organizationId));
  expect(records.map((r) => r.sessionId).sort()).toEqual(["a2", "b1"]);

  expect(await citations(seeded.proposals.mixed)).toEqual([
    v1Citation(alice.id, "a2"),
    v1Citation(bob.id, "b1"),
  ]);
  expect(await citations(seeded.proposals.onlySkipped)).toBeUndefined();

  const labels = await db
    .select({
      targetType: schema.dreamerLabelsTable.targetType,
      pieces: schema.dreamerLabelsTable.pieces,
    })
    .from(schema.dreamerLabelsTable)
    .where(eq(schema.dreamerLabelsTable.organizationId, organizationId));
  expect(
    labels.sort((a, b) => a.targetType.localeCompare(b.targetType)),
  ).toEqual([
    {
      targetType: "insight",
      pieces: [{ userId: alice.id, pieceKey: "a2", promptHashes: null }],
    },
    { targetType: "proposal", pieces: null },
  ]);
}

describe("dreamer evidence reconcile", () => {
  test("dreamerEvidence.reconcile reconciles a v1 organization, once", async ({
    makeOrganization,
    makeUser,
  }) => {
    const seeded = await seedV1({ makeOrganization, makeUser });
    const other = await seedV1({ makeOrganization, makeUser });

    expect(await dreamerEvidence.reconcile(seeded.organizationId)).toEqual({
      tombstonedDeleted: 1,
      tombstonedSkipped: 1,
      recordsRetracted: 2,
      snapshotsStripped: 2,
      labelsBackfilled: 1,
    });
    await expectReconciled(seeded);
    expect(await citations(other.proposals.mixed)).toEqual([
      v1Citation(other.alice.id, "a2"),
      v1Citation(other.alice.id, "s1-c2"),
      v1Citation(other.bob.id, "b1"),
    ]);

    expect(await dreamerEvidence.reconcile(seeded.organizationId)).toEqual(
      NOTHING_TO_DO,
    );
  });

  test("a v1 recreation of a tombstoned record is retracted again", async ({
    makeOrganization,
    makeUser,
  }) => {
    const seeded = await seedV1({ makeOrganization, makeUser });
    await dreamerEvidence.reconcile(seeded.organizationId);
    await dreamerTransaction((tx) =>
      tx
        .insert(schema.dreamerRecordsTable)
        .values({
          organizationId: seeded.organizationId,
          userId: seeded.alice.id,
          sessionId: "s1-c2",
          repo: "",
          project: "App",
          day: "2026-12-02",
          title: "again",
          promptsReviewed: 1,
          minerVersion: "v1",
        })
        .returning(),
    );

    expect(
      (await dreamerEvidence.reconcile(seeded.organizationId)).recordsRetracted,
    ).toBe(1);
  });

  test("a record that holds a withdrawn prompt under another name is retracted", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    // An older worker wrote the merged cut after the second piece's tombstone.
    await db.insert(schema.dreamerTombstonesTable).values({
      organizationId,
      userId,
      pieceKey: "s1-c1",
      reason: "deleted",
      promptHashes: [prompt(3)],
    });
    await dreamerTransaction((tx) =>
      tx
        .insert(schema.dreamerRecordsTable)
        .values(
          ["s1", "s2"].map((sessionId) => ({
            organizationId,
            userId,
            sessionId,
            repo: "",
            project: "App",
            day: "2026-12-02",
            title: "t",
            promptsReviewed: 4,
            minerVersion: "v2",
            promptHashes:
              sessionId === "s1"
                ? [prompt(0), prompt(3)]
                : [dreamerPromptHash({ sessionId, position: 3, text: "p" })],
          })),
        )
        .returning(),
    );

    expect(
      (await dreamerEvidence.reconcile(organizationId)).recordsRetracted,
    ).toBe(1);
    expect(
      await db
        .select({ sessionId: schema.dreamerRecordsTable.sessionId })
        .from(schema.dreamerRecordsTable),
    ).toEqual([{ sessionId: "s2" }]);
  });
});

/** Prompt `position` of session `s1`. */
function prompt(position: number) {
  return dreamerPromptHash({ sessionId: "s1", position, text: "p" });
}

describe("dreamer evidence write guard and delete trigger", () => {
  const RECORD = {
    sessionId: "s9",
    repo: "",
    project: "p",
    day: "2026-12-01",
    title: "t",
    promptsReviewed: 1,
    minerVersion: "v2",
  };
  const where = (organizationId: string) =>
    and(
      eq(schema.dreamerRecordsTable.organizationId, organizationId),
      eq(schema.dreamerRecordsTable.sessionId, "s9"),
    );
  const storedTombstones = (organizationId: string) =>
    db
      .select({
        pieceKey: schema.dreamerTombstonesTable.pieceKey,
        reason: schema.dreamerTombstonesTable.reason,
        promptHashes: schema.dreamerTombstonesTable.promptHashes,
        direct: schema.dreamerTombstonesTable.direct,
      })
      .from(schema.dreamerTombstonesTable)
      .where(eq(schema.dreamerTombstonesTable.organizationId, organizationId));
  const PUBLISHED = {
    repo: "",
    project: "p",
    day: "2026-12-01",
    title: "t",
    promptsReviewed: 2,
    minerVersion: "v2",
    tasks: [{ id: "t0", did: "a", skill: null, steps: "" }],
    problems: [],
  };
  /** Postgres's refusal, as the guard raises it. */
  const refused = { cause: { code: "55000" } };

  test("a write outside a v2 transaction is refused, as an older version's would be, while the person's deletion still cascades", async ({
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const values = { organizationId: org.id, userId: user.id, ...RECORD };
    await expect(
      db.insert(schema.dreamerRecordsTable).values(values),
    ).rejects.toMatchObject(refused);
    await dreamerTransaction((tx) =>
      tx.insert(schema.dreamerRecordsTable).values(values).returning(),
    );
    await expect(
      db.delete(schema.dreamerRecordsTable).where(where(org.id)),
    ).rejects.toMatchObject(refused);
    await expect(
      db
        .update(schema.dreamerRecordsTable)
        .set({ title: "v1" })
        .where(where(org.id)),
    ).rejects.toMatchObject(refused);
    const [insight] = await db
      .insert(schema.dreamerInsightsTable)
      .values({ organizationId: org.id, what: "w", kind: "problem" })
      .returning();
    const [record] = await db
      .select({ id: schema.dreamerRecordsTable.id })
      .from(schema.dreamerRecordsTable)
      .where(where(org.id));
    await expect(
      db
        .insert(schema.dreamerInsightEntriesTable)
        .values({ insightId: insight.id, recordId: record.id, entryId: "t0" }),
    ).rejects.toMatchObject(refused);
    await dreamerTransaction((tx) =>
      tx
        .insert(schema.dreamerInsightEntriesTable)
        .values({
          insightId: insight.id,
          recordId: record.id,
          entryId: "t0",
        })
        .returning(),
    );

    await db.delete(schema.usersTable).where(eq(schema.usersTable.id, user.id));

    expect(
      await db.select().from(schema.dreamerRecordsTable).where(where(org.id)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(schema.dreamerInsightEntriesTable)
        .where(eq(schema.dreamerInsightEntriesTable.insightId, insight.id)),
    ).toEqual([]);
    expect(await storedTombstones(org.id)).toEqual([]);

    const other = await makeUser();
    await dreamerTransaction((tx) =>
      tx
        .insert(schema.dreamerRecordsTable)
        .values({
          organizationId: org.id,
          userId: other.id,
          ...RECORD,
        })
        .returning(),
    );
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
    await db.insert(schema.dreamerTombstonesTable).values({
      organizationId: org.id,
      userId: user.id,
      pieceKey: "s9",
      reason: "skipped",
      promptHashes: [prompt(2)],
    });
    await dreamerTransaction((tx) =>
      tx
        .insert(schema.dreamerRecordsTable)
        .values({
          organizationId: org.id,
          userId: user.id,
          ...RECORD,
          promptHashes: [prompt(1)],
        })
        .returning(),
    );

    await dreamerTransaction((tx) =>
      tx.delete(schema.dreamerRecordsTable).where(where(org.id)),
    );

    expect(await storedTombstones(org.id)).toEqual([
      {
        pieceKey: "s9",
        reason: "skipped",
        promptHashes: [prompt(1), prompt(2)].sort(),
        direct: true,
      },
    ]);

    // A record of no known prompts makes the tombstone withdraw them all.
    await dreamerTransaction((tx) =>
      tx
        .insert(schema.dreamerRecordsTable)
        .values({
          organizationId: org.id,
          userId: user.id,
          ...RECORD,
        })
        .returning(),
    );
    await dreamerTransaction((tx) =>
      tx.delete(schema.dreamerRecordsTable).where(where(org.id)),
    );
    expect(await storedTombstones(org.id)).toMatchObject([
      { pieceKey: "s9", promptHashes: null, direct: true },
    ]);
  });

  test("a delete the evidence boundary accounts for leaves no tombstone", async ({
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await dreamerTransaction((tx) =>
      tx
        .insert(schema.dreamerRecordsTable)
        .values({
          organizationId: org.id,
          userId: user.id,
          ...RECORD,
        })
        .returning(),
    );
    await dreamerTransaction(async (tx) => {
      await tx.execute(sql`select set_config('dreamer.accounted', 'on', true)`);
      await tx.delete(schema.dreamerRecordsTable).where(where(org.id));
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
    await dreamerEvidence.publish({
      piece,
      record: { ...PUBLISHED, promptHashes: [prompt(0), prompt(1)] },
    });
    await dreamerTransaction((tx) =>
      tx
        .delete(schema.dreamerRecordsTable)
        .where(eq(schema.dreamerRecordsTable.organizationId, organizationId)),
    );

    // The same key, its prompts hashing to others: still withdrawn.
    expect(
      await dreamerEvidence.publish({
        piece,
        record: { ...PUBLISHED, promptHashes: [prompt(7), prompt(8)] },
      }),
    ).toBe("tombstoned");

    expect(
      await db
        .select()
        .from(schema.dreamerRecordsTable)
        .where(eq(schema.dreamerRecordsTable.organizationId, organizationId)),
    ).toEqual([]);
  });
});

describe("dreamerEvidence", () => {
  const task = (id: string, did: string) => ({
    id,
    did,
    skill: null,
    steps: "",
  });
  const publish = (
    piece: { organizationId: string; userId: string; pieceKey: string },
    tasks: ReturnType<typeof task>[],
  ) =>
    dreamerEvidence.publish({
      piece,
      record: {
        repo: "git@github.com:Acme/App.git",
        project: "App",
        day: "2026-12-01",
        title: "t",
        promptsReviewed: 3,
        minerVersion: "v2",
        tasks,
        problems: [],
      },
    });
  /** A Miner's record of the prompts. */
  const cut = (promptHashes: ReturnType<typeof prompt>[]) => ({
    record: {
      repo: "git@github.com:Acme/App.git",
      project: "App",
      day: "2026-12-01",
      title: "t",
      promptsReviewed: promptHashes.length,
      minerVersion: "v2",
      tasks: [task("t0", "a")],
      problems: [],
      promptHashes,
    },
  });
  const tombstones = () =>
    db
      .select({
        pieceKey: schema.dreamerTombstonesTable.pieceKey,
        promptHashes: schema.dreamerTombstonesTable.promptHashes,
      })
      .from(schema.dreamerTombstonesTable)
      .orderBy(schema.dreamerTombstonesTable.pieceKey);
  const storedTasks = async () =>
    (await db.select().from(schema.dreamerRecordsTable))[0].tasks.map(
      ({ id, did }) => ({ id, did }),
    );
  const proposal = async (
    organizationId: string,
    citations: DreamerCitation[],
  ) => {
    const run = await DreamerRunModel.create({
      organizationId,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    const [row] = await db
      .insert(schema.dreamerProposalsTable)
      .values({
        organizationId,
        runId: run.id,
        changeKind: "rule",
        scope: "personal",
        target: "CLAUDE.md",
        body: {},
        sessionsN: 1,
        sessionsM: 1,
        citations,
      })
      .returning({ id: schema.dreamerProposalsTable.id });
    return row.id;
  };
  const cite = (userId: string, pieceKey: string): DreamerCitation => ({
    pieceKey,
    userId,
    canonicalRepo: "github.com/acme/app",
    day: "2026-12-01",
    contentHash: null,
  });

  test("an entry id is never given twice in a record, and a changed entry leaves its insights", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const piece = { organizationId, userId, pieceKey: "s1" };
    await publish(piece, [task("t0", "a"), task("t1", "b"), task("t2", "c")]);
    const [record] = await db.select().from(schema.dreamerRecordsTable);
    const [insight] = await db
      .insert(schema.dreamerInsightsTable)
      .values({ organizationId, what: "w", kind: "problem" })
      .returning();
    await dreamerTransaction((tx) =>
      tx
        .insert(schema.dreamerInsightEntriesTable)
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
        .select({ entryId: schema.dreamerInsightEntriesTable.entryId })
        .from(schema.dreamerInsightEntriesTable),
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
    const read = await dreamerEvidence.read({ piece, promptHashes: null });
    // An identical resend keeps the version; another content does not.
    await publish(piece, [task("t0", "a")]);
    expect(
      (await dreamerEvidence.read({ piece, promptHashes: null })).version,
    ).toBe(read.version);
    await publish(piece, [task("t0", "b")]);

    const outcome = await dreamerEvidence.publish({
      piece,
      version: read.version,
      record: {
        repo: "r",
        project: "p",
        day: "2026-12-01",
        title: "t",
        promptsReviewed: 3,
        minerVersion: "v2",
        tasks: [task("t0", "stale")],
        problems: [],
      },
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
    const read = () => dreamerEvidence.read({ piece, promptHashes: null });
    const record = { ...cut([]).record, tasks: [task("t0", "a")] };
    await dreamerEvidence.publish({ piece, record });
    const first = (await read()).version;

    await dreamerEvidence.publish({
      piece,
      record: { ...record, day: "2026-12-02" },
    });
    const second = (await read()).version;
    await dreamerEvidence.publish({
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
    const read = () => dreamerEvidence.read({ piece, promptHashes: null });
    const { record } = cut([prompt(0), prompt(1)]);
    await dreamerEvidence.publish({
      piece,
      record: {
        ...record,
        tasks: [{ ...task("t0", "a"), promptHashes: [prompt(1), prompt(0)] }],
      },
    });
    const attributed = await read();
    // The same text, prompts listed in another order: the same evidence.
    await dreamerEvidence.publish({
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
      await dreamerEvidence.publish({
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
    await dreamerEvidence.publish({
      piece: piece("s1-c1"),
      ...cut([prompt(3), prompt(4)]),
    });
    await dreamerEvidence.publish({
      piece: piece("s1"),
      ...cut([0, 1, 2, 3, 4, 5].map(prompt)),
    });
    // Another person's record of the same prompts is theirs.
    await dreamerEvidence.publish({
      piece: { organizationId, userId: other, pieceKey: "s1" },
      ...cut([prompt(3)]),
    });
    const cited = await proposal(organizationId, [cite(userId, "s1")]);

    // The piece grew by a prompt its record never held.
    await dreamerEvidence.retract({
      ...piece("s1-c1"),
      reason: "skipped",
      promptHashes: [prompt(3), prompt(4), prompt(5)],
    });

    expect(
      await db
        .select({
          userId: schema.dreamerRecordsTable.userId,
          sessionId: schema.dreamerRecordsTable.sessionId,
        })
        .from(schema.dreamerRecordsTable),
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
    expect(
      await db
        .select({ id: schema.dreamerProposalsTable.id })
        .from(schema.dreamerProposalsTable)
        .where(eq(schema.dreamerProposalsTable.id, cited)),
    ).toEqual([]);

    // A piece cut anew around them: only the one that holds none stands.
    expect(
      await dreamerEvidence.publish({
        piece: piece("s1-c2"),
        ...cut([prompt(5), prompt(6)]),
      }),
    ).toBe("tombstoned");
    expect(
      await dreamerEvidence.publish({
        piece: piece("s1-c3"),
        ...cut([prompt(0), prompt(1)]),
      }),
    ).toBe("created");

    // A later retraction adds to what the tombstone withdrew.
    await dreamerEvidence.retract({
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
    await db.insert(schema.dreamerTombstonesTable).values({
      ...piece("s1-c1"),
      reason: "deleted",
    });

    await dreamerEvidence.retract({
      ...piece("s1-c1"),
      reason: "skipped",
      promptHashes: [prompt(3)],
    });

    expect(await tombstones()).toEqual([
      { pieceKey: "s1-c1", promptHashes: null },
    ]);
    for (const pieceKey of ["s1", "s1-c2"]) {
      expect(
        await dreamerEvidence.read({
          piece: piece(pieceKey),
          promptHashes: [prompt(0)],
        }),
      ).toMatchObject({ tombstoned: true });
    }
    // Nor a CLI's record, which names no prompts: it may hold one.
    expect(
      await dreamerEvidence.read({ piece: piece("s1"), promptHashes: null }),
    ).toMatchObject({ tombstoned: true });
    // Another session of the person's is not withdrawn.
    expect(
      await dreamerEvidence.read({ piece: piece("s2"), promptHashes: null }),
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
    const records = await db
      .select({
        id: schema.dreamerRecordsTable.id,
        sessionId: schema.dreamerRecordsTable.sessionId,
      })
      .from(schema.dreamerRecordsTable)
      .orderBy(schema.dreamerRecordsTable.sessionId);
    const evidence = Object.fromEntries(
      await Promise.all(
        records.map(
          async ({ id, sessionId }) =>
            [
              id,
              (
                await dreamerEvidence.read({
                  piece: piece(sessionId),
                  promptHashes: null,
                })
              ).version,
            ] as const,
        ),
      ),
    );
    const run = await DreamerRunModel.create({
      organizationId,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    const claimed = await DreamerRunModel.claim(run.id);
    if (!claimed) throw new Error("the run was not claimed");
    // The second record changes after the run read it.
    await publish(piece("s2"), [task("t0", "b, again")]);

    await DreamerRunModel.saveOutput({
      lease: { id: run.id, claim: claimed.claim },
      organizationId,
      evidence,
      insights: [],
      proposals: [],
      noChanges: [],
      state: (standing) => ({ stage: "done", seen: [...standing] }),
    });
    const [done] = await db
      .select({ state: schema.dreamerRunsTable.state })
      .from(schema.dreamerRunsTable)
      .where(eq(schema.dreamerRunsTable.id, run.id));
    expect(done.state).toEqual({ stage: "done", seen: [records[0].id] });
  });

  test("retracting a piece an unfinished run quotes drops the run's state and claim: its worker saves nothing more, and learns it lost the run", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const piece = { organizationId, userId, pieceKey: "s1" };
    await publish(piece, [task("t0", "a")]);
    const [record] = await db.select().from(schema.dreamerRecordsTable);
    const run = await DreamerRunModel.create({
      organizationId,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    const claimed = await DreamerRunModel.claim(run.id);
    if (!claimed) throw new Error("the run was not claimed");
    const quoting = {
      stage: "grouper" as const,
      refs: { "s1:t0": { recordId: record.id, entryId: "t0" } },
      grouper: "a",
    };
    await DreamerRunModel.saveState({
      id: run.id,
      claim: claimed.claim,
      state: quoting,
      records: [record.id],
    });

    await dreamerEvidence.retract({ ...piece, reason: "deleted" });

    const runRow = async () =>
      (
        await db
          .select()
          .from(schema.dreamerRunsTable)
          .where(eq(schema.dreamerRunsTable.id, run.id))
      )[0];
    expect(await runRow()).toMatchObject({
      status: "running",
      state: null,
      claimToken: null,
    });
    await expect(
      DreamerRunModel.saveState({
        id: run.id,
        claim: claimed.claim,
        state: quoting,
        records: [record.id],
      }),
    ).rejects.toBeInstanceOf(DreamerLostClaim);
    expect((await runRow()).state).toBeNull();
  });

  test("a state that read a record retracted before its first save is not kept: the run loses its claim", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const piece = { organizationId, userId, pieceKey: "s1" };
    await publish(piece, [task("t0", "a")]);
    const [record] = await db.select().from(schema.dreamerRecordsTable);
    const run = await DreamerRunModel.create({
      organizationId,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    const claimed = await DreamerRunModel.claim(run.id);
    if (!claimed) throw new Error("the run was not claimed");
    // Read before the retraction; the state holds nothing durable yet, so
    // the retraction finds no run to scrub.
    const loaded = {
      stage: "grouper" as const,
      entries: [{ id: "s1:t0", text: "a" }],
    };

    await dreamerEvidence.retract({ ...piece, reason: "deleted" });

    await expect(
      DreamerRunModel.saveState({
        id: run.id,
        claim: claimed.claim,
        state: loaded,
        records: [record.id],
      }),
    ).rejects.toBeInstanceOf(DreamerLostClaim);
    const [row] = await db
      .select()
      .from(schema.dreamerRunsTable)
      .where(eq(schema.dreamerRunsTable.id, run.id));
    expect(row).toMatchObject({
      status: "running",
      state: null,
      claimToken: null,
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
      promptHashes: DreamerPromptHash[] | null,
    ): DreamerCitation => ({ ...cite(alice, pieceKey), promptHashes });
    await dreamerEvidence.publish({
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
    const labelId = crypto.randomUUID();
    await db.insert(schema.dreamerLabelsTable).values({
      organizationId,
      targetType: "insight",
      targetId: labelId,
      label: "bad",
      feedback: "no",
      pieces: [
        { userId: alice, pieceKey: "s1-c1", promptHashes: [prompt(3)] },
        { userId: bob, pieceKey: "b1", promptHashes: null },
      ],
    });
    // The session is cut anew as one piece: the first cut's record goes,
    // and what cites it stays as written.
    await dreamerEvidence.supersede({ pieces: [piece("s1-c1")] });
    await dreamerEvidence.publish({
      piece: piece("s1"),
      ...cut([0, 1, 2, 3, 4].map(prompt)),
    });

    await dreamerEvidence.retract({ ...piece("s1"), reason: "deleted" });

    expect(await citations(recut)).toEqual([cite(bob, "b1")]);
    expect(await citations(apart)).toEqual([
      hers("s1-c2", [prompt(9)]),
      cite(bob, "b1"),
    ]);
    expect(await citations(legacy)).toEqual([cite(bob, "b1")]);
    expect(
      await db
        .select({ pieces: schema.dreamerLabelsTable.pieces })
        .from(schema.dreamerLabelsTable),
    ).toEqual([
      { pieces: [{ userId: bob, pieceKey: "b1", promptHashes: null }] },
    ]);
  });

  test("a retraction whose prompts are unknown takes every cut of the session, a merged one written before it too", async ({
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
    // A record that names no prompts, and the merged cut written meanwhile.
    await publish(piece("s1-c1"), [task("t0", "a")]);
    await dreamerEvidence.publish({
      piece: piece("s1"),
      ...cut([0, 1, 2].map(prompt)),
    });
    // Another session of hers stays.
    await publish(piece("s2"), [task("t0", "b")]);
    const merged = await proposal(organizationId, [
      { ...cite(alice, "s1"), promptHashes: [0, 1, 2].map(prompt) },
      cite(bob, "b1"),
    ]);

    await dreamerEvidence.retract({ ...piece("s1-c1"), reason: "deleted" });

    expect(
      await db
        .select({ sessionId: schema.dreamerRecordsTable.sessionId })
        .from(schema.dreamerRecordsTable),
    ).toEqual([{ sessionId: "s2" }]);
    expect(await tombstones()).toEqual([
      { pieceKey: "s1", promptHashes: [0, 1, 2].map(prompt).sort() },
      { pieceKey: "s1-c1", promptHashes: null },
    ]);
    expect(await citations(merged)).toEqual([cite(bob, "b1")]);
    // The Miner never cuts the session again.
    expect(
      await dreamerEvidence.read({
        piece: piece("s1-c4"),
        promptHashes: [prompt(7)],
      }),
    ).toMatchObject({ tombstoned: true });
  });

  test("retracting a piece again after its record went keeps what the first retraction withdrew", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const piece = (pieceKey: string) => ({ organizationId, userId, pieceKey });
    await dreamerEvidence.publish({
      piece: piece("s1-c1"),
      ...cut([prompt(3)]),
    });
    await dreamerEvidence.publish({
      piece: piece("s1-c2"),
      ...cut([prompt(4)]),
    });

    // A double click: the second finds no record.
    await dreamerEvidence.retract({ ...piece("s1-c1"), reason: "deleted" });
    await dreamerEvidence.retract({ ...piece("s1-c1"), reason: "deleted" });

    expect(await tombstones()).toEqual([
      { pieceKey: "s1-c1", promptHashes: [prompt(3)] },
    ]);
    expect(
      await db
        .select({ sessionId: schema.dreamerRecordsTable.sessionId })
        .from(schema.dreamerRecordsTable),
    ).toEqual([{ sessionId: "s1-c2" }]);
    expect(
      await dreamerEvidence.read({
        piece: piece("s1-c3"),
        promptHashes: [prompt(5)],
      }),
    ).toMatchObject({ tombstoned: false });
  });

  test("a run's proposal keeps the prompts of each record it cites", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const piece = (pieceKey: string) => ({ organizationId, userId, pieceKey });
    await dreamerEvidence.publish({
      piece: piece("s1"),
      ...cut([prompt(0), prompt(1)]),
    });
    await publish(piece("s2"), [task("t0", "b")]);
    const recordOf = async (sessionId: string) =>
      (
        await db
          .select({ id: schema.dreamerRecordsTable.id })
          .from(schema.dreamerRecordsTable)
          .where(eq(schema.dreamerRecordsTable.sessionId, sessionId))
      )[0].id;
    const run = await DreamerRunModel.create({
      organizationId,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    const claimed = await DreamerRunModel.claim(run.id);
    if (!claimed) throw new Error("the run was not claimed");

    const versionOf = async (pieceKey: string) =>
      (
        await dreamerEvidence.read({
          piece: piece(pieceKey),
          promptHashes: null,
        })
      ).version;

    await DreamerRunModel.saveOutput({
      lease: { id: run.id, claim: claimed.claim },
      organizationId,
      evidence: {
        [await recordOf("s1")]: await versionOf("s1"),
        [await recordOf("s2")]: await versionOf("s2"),
      },
      insights: [],
      noChanges: [],
      proposals: [
        {
          changeKind: "rule",
          scope: "personal",
          repo: null,
          target: "CLAUDE.md",
          body: {},
          sessionsN: 2,
          sessionsM: 2,
          fingerprint: "f",
          intentKey: "i",
          citations: [
            { ...cite(userId, "s1"), recordId: await recordOf("s1") },
            { ...cite(userId, "s2"), recordId: await recordOf("s2") },
          ],
          insightKeys: [],
        },
      ],
      state: () => ({ stage: "done" }),
    });

    const [saved] = await db
      .select({ citations: schema.dreamerProposalsTable.citations })
      .from(schema.dreamerProposalsTable);
    expect(saved.citations).toEqual([
      { ...cite(userId, "s1"), promptHashes: [prompt(0), prompt(1)] },
      { ...cite(userId, "s2"), promptHashes: null },
    ]);
  });

  test("a proposal whose cited evidence changed before publication is not kept: its support was measured with it", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const piece = (pieceKey: string) => ({ organizationId, userId, pieceKey });
    await publish(piece("s1"), [task("t0", "a")]);
    await publish(piece("s2"), [task("t0", "b")]);
    const records = Object.fromEntries(
      (
        await db
          .select({
            id: schema.dreamerRecordsTable.id,
            sessionId: schema.dreamerRecordsTable.sessionId,
          })
          .from(schema.dreamerRecordsTable)
      ).map(({ id, sessionId }) => [sessionId, id]),
    );
    const evidence = Object.fromEntries(
      await Promise.all(
        ["s1", "s2"].map(
          async (sessionId) =>
            [
              records[sessionId],
              (
                await dreamerEvidence.read({
                  piece: piece(sessionId),
                  promptHashes: null,
                })
              ).version,
            ] as const,
        ),
      ),
    );
    const run = await DreamerRunModel.create({
      organizationId,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    const claimed = await DreamerRunModel.claim(run.id);
    if (!claimed) throw new Error("the run was not claimed");
    // The second record changes after the run routed its proposals.
    await publish(piece("s2"), [task("t0", "b, again")]);
    const proposalOf = (target: string, sessionIds: string[]) => ({
      changeKind: "rule" as const,
      scope: "personal" as const,
      repo: null,
      target,
      body: {},
      sessionsN: sessionIds.length,
      sessionsM: sessionIds.length,
      fingerprint: target,
      intentKey: target,
      citations: sessionIds.map((sessionId) => ({
        ...cite(userId, sessionId),
        recordId: records[sessionId],
      })),
      insightKeys: [],
    });

    await DreamerRunModel.saveOutput({
      lease: { id: run.id, claim: claimed.claim },
      organizationId,
      evidence,
      insights: [],
      noChanges: [],
      proposals: [
        proposalOf("BOTH.md", ["s1", "s2"]),
        proposalOf("ONE.md", ["s1"]),
      ],
      state: () => ({ stage: "done" }),
    });

    expect(
      await db
        .select({ target: schema.dreamerProposalsTable.target })
        .from(schema.dreamerProposalsTable),
    ).toEqual([{ target: "ONE.md" }]);
  });

  describe("a run's publication, when cited evidence is withdrawn before it", () => {
    const runOf = async (organizationId: string) => {
      const run = await DreamerRunModel.create({
        organizationId,
        startedByUserId: null,
        pipelineVersion: "test",
      });
      const claimed = await DreamerRunModel.claim(run.id);
      if (!claimed) throw new Error("the run was not claimed");
      return { id: run.id, claim: claimed.claim };
    };

    /** The ids of the records, by session, and each as the run read it. */
    const readAll = async (
      piece: (pieceKey: string) => {
        organizationId: string;
        userId: string;
        pieceKey: string;
      },
      sessionIds: string[],
    ) => {
      const rows = await db
        .select({
          id: schema.dreamerRecordsTable.id,
          sessionId: schema.dreamerRecordsTable.sessionId,
        })
        .from(schema.dreamerRecordsTable);
      const records = Object.fromEntries(
        rows.map(({ id, sessionId }) => [sessionId, id]),
      );
      const evidence = Object.fromEntries(
        await Promise.all(
          sessionIds.map(
            async (sessionId) =>
              [
                records[sessionId],
                (
                  await dreamerEvidence.read({
                    piece: piece(sessionId),
                    promptHashes: null,
                  })
                ).version,
              ] as const,
          ),
        ),
      );
      return { records, evidence };
    };

    /** The insights a proposal is linked to. */
    const linkedInsights = async (proposalId: string) =>
      (
        await db
          .select({ insightId: schema.dreamerProposalInsightsTable.insightId })
          .from(schema.dreamerProposalInsightsTable)
          .where(eq(schema.dreamerProposalInsightsTable.proposalId, proposalId))
      )
        .map((row) => row.insightId)
        .sort();

    const savedProposals = () =>
      db
        .select({
          id: schema.dreamerProposalsTable.id,
          target: schema.dreamerProposalsTable.target,
          citations: schema.dreamerProposalsTable.citations,
          createdAt: schema.dreamerProposalsTable.createdAt,
        })
        .from(schema.dreamerProposalsTable)
        .orderBy(schema.dreamerProposalsTable.createdAt);

    test("a proposal that lost a citation is skipped, its index's timestamp left unused; the others keep their places, prompts and links", async ({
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
      await dreamerEvidence.publish({
        piece: piece("s1"),
        ...cut([prompt(0), prompt(1)]),
      });
      for (const sessionId of ["s2", "s3", "s4"]) {
        await publish(piece(sessionId), [task("t0", sessionId)]);
      }
      const { records, evidence } = await readAll(piece, [
        "s1",
        "s2",
        "s3",
        "s4",
      ]);
      const lease = await runOf(organizationId);
      await dreamerEvidence.retract({ ...piece("s2"), reason: "deleted" });

      const entry = (sessionId: string) => ({
        recordId: records[sessionId],
        entryId: "t0",
      });
      const citing = (sessionIds: string[]) =>
        sessionIds.map((sessionId) => ({
          ...cite(userId, sessionId),
          recordId: records[sessionId],
        }));
      const insight = (key: string, sessionIds: string[]) => ({
        key,
        id: crypto.randomUUID(),
        existing: false,
        what: key,
        kind: "problem" as const,
        description: "",
        quotes: [],
        revised: false,
        entries: sessionIds.map(entry),
      });
      const proposalOf = (
        target: string,
        sessionIds: string[],
        insightKey: string,
      ) => ({
        changeKind: "rule" as const,
        scope: "personal" as const,
        repo: null,
        target,
        body: {},
        sessionsN: sessionIds.length,
        sessionsM: sessionIds.length,
        fingerprint: target,
        intentKey: target,
        citations: citing(sessionIds),
        insightKeys: [insightKey],
      });
      const first = insight("i0", ["s1"]);
      const second = insight("i1", ["s2", "s3", "s4"]);

      await DreamerRunModel.saveOutput({
        lease,
        organizationId,
        evidence,
        insights: [first, second],
        proposals: [
          proposalOf("LOST-ONE.md", ["s2", "s3"], "i1"),
          proposalOf("KEPT-1.md", ["s1", "s3"], "i0"),
          proposalOf("LOST-ALL.md", ["s2"], "i1"),
          proposalOf("KEPT-3.md", ["s4"], "i1"),
        ],
        noChanges: [],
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
            { ...cite(userId, "s3"), promptHashes: null },
          ],
        },
        {
          target: "KEPT-3.md",
          citations: [{ ...cite(userId, "s4"), promptHashes: null }],
        },
      ]);
      // Each output keeps the millisecond of its index: the first insight's
      // is the run's base, and the skipped proposals' are left unused.
      const [insightCreated] = await db
        .select({ createdAt: schema.dreamerInsightsTable.createdAt })
        .from(schema.dreamerInsightsTable)
        .where(eq(schema.dreamerInsightsTable.id, first.id));
      const [kept1, kept3] = proposals;
      expect(
        kept1.createdAt.getTime() - insightCreated.createdAt.getTime(),
      ).toBe(1);
      expect(kept3.createdAt.getTime() - kept1.createdAt.getTime()).toBe(2);
      expect(await linkedInsights(kept1.id)).toEqual([first.id]);
      expect(await linkedInsights(kept3.id)).toEqual([second.id]);
      // The withdrawn record's entry leaves the insight; the rest stay.
      expect(
        (
          await db
            .select({ recordId: schema.dreamerInsightEntriesTable.recordId })
            .from(schema.dreamerInsightEntriesTable)
            .where(eq(schema.dreamerInsightEntriesTable.insightId, second.id))
        )
          .map((row) => row.recordId)
          .sort(),
      ).toEqual([records.s3, records.s4].sort());
      const [run] = await db
        .select({ status: schema.dreamerRunsTable.status })
        .from(schema.dreamerRunsTable)
        .where(eq(schema.dreamerRunsTable.id, lease.id));
      expect(run.status).toBe("done");

      // Only the kept proposals are linked to the insights they came from.
      expect(
        (
          await db
            .select({
              proposalId: schema.dreamerProposalInsightsTable.proposalId,
              insightId: schema.dreamerProposalInsightsTable.insightId,
            })
            .from(schema.dreamerProposalInsightsTable)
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

    test("a run whose every proposal lost a citation publishes none, and still finishes with its insights", async ({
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
      const { records, evidence } = await readAll(piece, ["s1", "s2"]);
      const lease = await runOf(organizationId);
      await dreamerEvidence.retract({ ...piece("s2"), reason: "deleted" });
      const insightId = crypto.randomUUID();

      await DreamerRunModel.saveOutput({
        lease,
        organizationId,
        evidence,
        insights: [
          {
            key: "i0",
            id: insightId,
            existing: false,
            what: "w",
            kind: "problem",
            description: "",
            quotes: [],
            revised: false,
            entries: ["s1", "s2"].map((sessionId) => ({
              recordId: records[sessionId],
              entryId: "t0",
            })),
          },
        ],
        proposals: [
          {
            changeKind: "rule",
            scope: "personal",
            repo: null,
            target: "CLAUDE.md",
            body: {},
            sessionsN: 1,
            sessionsM: 1,
            fingerprint: "f",
            intentKey: "i",
            citations: [{ ...cite(userId, "s2"), recordId: records.s2 }],
            insightKeys: ["i0"],
          },
        ],
        noChanges: [],
        state: () => ({ stage: "done" }),
      });

      expect(await savedProposals()).toEqual([]);
      expect(
        await db
          .select({ recordId: schema.dreamerInsightEntriesTable.recordId })
          .from(schema.dreamerInsightEntriesTable)
          .where(eq(schema.dreamerInsightEntriesTable.insightId, insightId)),
      ).toEqual([{ recordId: records.s1 }]);
      const [run] = await db
        .select({ status: schema.dreamerRunsTable.status })
        .from(schema.dreamerRunsTable)
        .where(eq(schema.dreamerRunsTable.id, lease.id));
      expect(run.status).toBe("done");

      expect(
        await db.select().from(schema.dreamerProposalInsightsTable),
      ).toEqual([]);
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
        .insert(schema.dreamerInsightsTable)
        .values({
          organizationId: params.organizationId,
          what: "w",
          kind: "problem",
          noChange: { ...EARLIER, runId: params.runId },
          createdRunId: params.runId,
        })
        .returning({ id: schema.dreamerInsightsTable.id });
      await dreamerTransaction((tx) =>
        tx
          .insert(schema.dreamerInsightEntriesTable)
          .values(
            params.entries.map((entry) => ({ ...entry, insightId: row.id })),
          )
          .returning(),
      );
      return row.id;
    };
    const noChangeOf = async (insightId: string) => {
      const [row] = await db
        .select({ noChange: schema.dreamerInsightsTable.noChange })
        .from(schema.dreamerInsightsTable)
        .where(eq(schema.dreamerInsightsTable.id, insightId));
      return row?.noChange;
    };
    const recordsBySession = async () =>
      Object.fromEntries(
        (
          await db
            .select({
              id: schema.dreamerRecordsTable.id,
              sessionId: schema.dreamerRecordsTable.sessionId,
            })
            .from(schema.dreamerRecordsTable)
        ).map(({ id, sessionId }) => [sessionId, id]),
      );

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
      const records = await recordsBySession();
      const { id: runId } = await DreamerRunModel.create({
        organizationId,
        startedByUserId: null,
        pipelineVersion: "test",
      });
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
          .select({ entryId: schema.dreamerInsightEntriesTable.entryId })
          .from(schema.dreamerInsightEntriesTable)
          .where(eq(schema.dreamerInsightEntriesTable.insightId, losing)),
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
      const records = await recordsBySession();
      const entry = (sessionId: string) => ({
        recordId: records[sessionId],
        entryId: "t0",
      });
      const evidence = Object.fromEntries(
        await Promise.all(
          ["s1", "s2", "s3", "s4"].map(
            async (sessionId) =>
              [
                records[sessionId],
                (
                  await dreamerEvidence.read({
                    piece: piece(sessionId),
                    promptHashes: null,
                  })
                ).version,
              ] as const,
          ),
        ),
      );
      const { id: earlierRunId } = await DreamerRunModel.create({
        organizationId,
        startedByUserId: null,
        pipelineVersion: "test",
      });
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
      const run = await DreamerRunModel.create({
        organizationId,
        startedByUserId: null,
        pipelineVersion: "test",
      });
      const claimed = await DreamerRunModel.claim(run.id);
      if (!claimed) throw new Error("the run was not claimed");
      // The proposal cites s4, which is gone by publication: it is skipped.
      await dreamerEvidence.retract({ ...piece("s4"), reason: "deleted" });
      const kept = (key: keyof typeof ids, sessionIds: string[]) => ({
        key,
        id: ids[key],
        existing: true,
        what: "w",
        kind: "problem" as const,
        description: "",
        quotes: [],
        revised: false,
        entries: sessionIds.map(entry),
      });

      await DreamerRunModel.saveOutput({
        lease: { id: run.id, claim: claimed.claim },
        organizationId,
        evidence,
        insights: [
          kept("gained", ["s1", "s2"]),
          kept("redecided", ["s1", "s2"]),
          kept("proposedFrom", ["s3"]),
          kept("untouched", ["s3"]),
        ],
        proposals: [
          {
            changeKind: "rule",
            scope: "personal",
            repo: null,
            target: "CLAUDE.md",
            body: {},
            sessionsN: 1,
            sessionsM: 1,
            fingerprint: "f",
            intentKey: "i",
            citations: [{ ...cite(userId, "s4"), recordId: records.s4 }],
            insightKeys: ["proposedFrom"],
          },
        ],
        noChanges: [
          {
            insightKey: "redecided",
            reason: "Too rare to act on",
            category: "not_actionable",
          },
        ],
        state: () => ({ stage: "done" }),
      });

      expect(await db.select().from(schema.dreamerProposalsTable)).toEqual([]);
      expect(await noChangeOf(ids.gained)).toBeNull();
      expect(await noChangeOf(ids.redecided)).toEqual({
        reason: "Too rare to act on",
        category: "not_actionable",
        runId: run.id,
      });
      expect(await noChangeOf(ids.proposedFrom)).toBeNull();
      expect(await noChangeOf(ids.untouched)).toEqual({
        ...EARLIER,
        runId: earlierRunId,
      });
    });
  });

  test("a cut a sibling's withdrawal took before its prompts were known stands again once the Miner reviews it and it holds none of them", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const piece = (pieceKey: string) => ({ organizationId, userId, pieceKey });
    // Two cuts reviewed before prompts were kept.
    await publish(piece("s1-c1"), [task("t0", "a")]);
    await publish(piece("s1-c2"), [task("t0", "b")]);
    // The Miner's state as a run that stopped right after the withdrawal
    // left it: the second cut still has its record there.
    await db.insert(schema.codingSessionsTable).values({
      organizationId,
      userId,
      clientId: "claude-code",
      sessionId: "s1",
      repo: "git@github.com:Acme/App.git",
      project: "App",
      title: "t",
      files: [],
      minerState: {
        minerVersion: "v1",
        pieces: {
          "s1-c1": { checkpoint: null, record: null, skipped: "private" },
          "s1-c2": { checkpoint: null, record: { tasks: [] }, skipped: null },
        },
      },
    });

    // The new Miner finds the first private.
    await dreamerEvidence.retract({
      ...piece("s1-c1"),
      reason: "skipped",
      promptHashes: [prompt(0), prompt(1)],
    });

    // The second may hold its prompts: it goes until it is reviewed again.
    expect(await db.select().from(schema.dreamerRecordsTable)).toEqual([]);
    const withdrawn = [
      { pieceKey: "s1-c1", promptHashes: [prompt(0), prompt(1)].sort() },
      { pieceKey: "s1-c2", promptHashes: [prompt(0), prompt(1)].sort() },
    ];
    expect(await tombstones()).toEqual(withdrawn);
    // The next run's reconcile does not take the second for good either.
    expect(await dreamerEvidence.reconcile(organizationId)).toEqual(
      NOTHING_TO_DO,
    );
    expect(await tombstones()).toEqual(withdrawn);
    // Reviewed with its own prompts, none of them withdrawn: it stands.
    expect(
      await dreamerEvidence.read({
        piece: piece("s1-c2"),
        promptHashes: [prompt(2), prompt(3)],
      }),
    ).toMatchObject({ tombstoned: false });
    expect(
      await dreamerEvidence.publish({
        piece: piece("s1-c2"),
        ...cut([prompt(2), prompt(3)]),
      }),
    ).toBe("created");
    // A cut that holds a withdrawn prompt stays out, under any name.
    expect(
      await dreamerEvidence.publish({
        piece: piece("s1-c3"),
        ...cut([prompt(1), prompt(4)]),
      }),
    ).toBe("tombstoned");
    // Every reader takes it as evidence, and a reconcile leaves it.
    const [record] = await db
      .select({ id: schema.dreamerRecordsTable.id })
      .from(schema.dreamerRecordsTable);
    expect(
      await DreamerRecordModel.findPlaces(organizationId, [record.id]),
    ).toHaveLength(1);
    expect(await dreamerEvidence.reconcile(organizationId)).toEqual(
      NOTHING_TO_DO,
    );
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
    const hers = (
      pieceKey: string,
      promptHashes: DreamerPromptHash[] | null,
    ): DreamerCitation => ({ ...cite(alice, pieceKey), promptHashes });
    // A cut superseded since by the merged one, cited as it was.
    const superseded = await proposal(organizationId, [
      hers("s1-c1", [prompt(3)]),
      cite(bob, "b1"),
    ]);
    const unrelated = await proposal(organizationId, [
      hers("a9", [
        dreamerPromptHash({ sessionId: "a9", position: 0, text: "p" }),
      ]),
      cite(bob, "b1"),
    ]);
    await db.insert(schema.dreamerLabelsTable).values({
      organizationId,
      targetType: "insight",
      targetId: crypto.randomUUID(),
      label: "bad",
      feedback: "no",
      pieces: [
        { userId: alice, pieceKey: "s1-c1", promptHashes: [prompt(3)] },
        { userId: bob, pieceKey: "b1", promptHashes: null },
      ],
    });
    await dreamerEvidence.publish({
      piece: piece("s1"),
      ...cut([0, 1, 2, 3].map(prompt)),
    });
    // The merged record is deleted directly, past the evidence boundary.
    await dreamerTransaction((tx) =>
      tx
        .delete(schema.dreamerRecordsTable)
        .where(eq(schema.dreamerRecordsTable.sessionId, "s1")),
    );
    const version = async (id: string) =>
      (
        await db.execute<{ v: string }>(
          sql`select xmin::text as v from dreamer_proposals where id = ${id}`,
        )
      ).rows[0].v;
    const untouched = await version(unrelated);

    expect(await dreamerEvidence.reconcile(organizationId)).toEqual({
      ...NOTHING_TO_DO,
      snapshotsStripped: 2,
    });

    expect(await citations(superseded)).toEqual([cite(bob, "b1")]);
    expect(
      await db
        .select({ pieces: schema.dreamerLabelsTable.pieces })
        .from(schema.dreamerLabelsTable),
    ).toEqual([
      { pieces: [{ userId: bob, pieceKey: "b1", promptHashes: null }] },
    ]);
    expect(await version(unrelated)).toBe(untouched);

    // A retraction of another session of hers writes none of them either.
    await dreamerEvidence.retract({ ...piece("s5"), reason: "deleted" });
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
        await dreamerEvidence.vanishedPieces({
          organizationId,
          userId,
          sessionId: "build",
          keep: ["build"],
        })
      ).map(({ pieceKey }) => pieceKey),
    ).toEqual(["build-c2"]);
    expect(
      (
        await DreamerRecordModel.findForJob(organizationId, {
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
    const label = (
      targetType: "insight" | "proposal",
      targetId: string,
      pieces: DreamerPieceRef[] | null,
    ) => ({
      organizationId,
      targetType,
      targetId,
      label: "bad" as const,
      feedback: "no",
      pieces,
    });
    const sharedInsight = crypto.randomUUID();
    const bobsInsight = crypto.randomUUID();
    await db.insert(schema.dreamerLabelsTable).values([
      label("proposal", hers, null),
      label("insight", sharedInsight, [
        { userId: bob.id, pieceKey: "b1" },
        { userId: alice.id, pieceKey: "s1" },
      ]),
      label("insight", crypto.randomUUID(), [
        { userId: alice.id, pieceKey: "s1" },
      ]),
      // Another person's piece of the same name stays.
      label("insight", bobsInsight, [{ userId: bob.id, pieceKey: "s1" }]),
    ]);

    await UserModel.delete(alice.id);

    expect(
      await db
        .select({
          id: schema.dreamerProposalsTable.id,
          citations: schema.dreamerProposalsTable.citations,
        })
        .from(schema.dreamerProposalsTable),
    ).toEqual([{ id: both, citations: [cite(bob.id, "b1")] }]);
    expect(
      await db
        .select({
          targetId: schema.dreamerLabelsTable.targetId,
          pieces: schema.dreamerLabelsTable.pieces,
        })
        .from(schema.dreamerLabelsTable)
        .orderBy(schema.dreamerLabelsTable.targetId),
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
