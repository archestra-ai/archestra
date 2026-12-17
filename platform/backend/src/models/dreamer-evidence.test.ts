import fs from "node:fs";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import type { DreamerCitation, DreamerPieceRef } from "@/types/dreamer";
import { dreamerEvidence } from "./dreamer-evidence";
import DreamerRunModel from "./dreamer-run";
import UserModel from "./user";

const NOTHING_TO_DO = {
  tombstonedDeleted: 0,
  tombstonedSkipped: 0,
  recordsRetracted: 0,
  proposalsSnapshotted: 0,
  labelsBackfilled: 0,
};

/**
 * The data statements of the migration that added the tombstones. Its DDL is
 * already in the test schema (the PGlite snapshot ran every migration), and the
 * data statements are idempotent, so they replay over a v1 fixture.
 */
async function replayMigrationData() {
  const statements = fs
    .readFileSync(
      path.join(__dirname, "../database/migrations/0700_wonderful_selene.sql"),
      "utf-8",
    )
    .split("--> statement-breakpoint")
    .map((statement) => statement.replace(/^\s*--.*$/gm, "").trim())
    .filter((statement) => /^(INSERT|DELETE|UPDATE)\b/.test(statement));
  expect(statements).toHaveLength(5);
  for (const statement of statements) await db.execute(sql.raw(statement));
}

/**
 * A v1 organization: Alice's session has a piece with a record, a piece whose
 * record she deleted, and a piece the Miner skipped as private that still has
 * an earlier record; Bob has one record. Proposals cite them through lessons'
 * insights and lessons' own entries; one insight carries a label.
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
    const [row] = await db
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
      .returning();
    return row.id;
  };
  const aliceKept = await record(alice.id, "s1");
  const aliceSkipped = await record(alice.id, "s1-c2");
  const bobRecord = await record(bob.id, "b1");

  const [run] = await db
    .insert(schema.dreamerRunsTable)
    .values({ organizationId, seq: 1, pipelineVersion: "v1" })
    .returning();
  const runId = run.id;
  const insight = async (entries: { recordId: string; entryId: string }[]) => {
    const [row] = await db
      .insert(schema.dreamerInsightsTable)
      .values({ organizationId, what: "w", createdRunId: runId })
      .returning();
    await db
      .insert(schema.dreamerInsightEntriesTable)
      .values(entries.map((entry) => ({ insightId: row.id, ...entry })));
    return row.id;
  };
  const lesson = async (params: {
    insightIds?: string[];
    entries?: { recordId: string; entryId: string }[];
  }) => {
    const [row] = await db
      .insert(schema.dreamerLessonsTable)
      .values({
        organizationId,
        runId,
        text: "l",
        changeKind: "rule",
        scope: "team",
      })
      .returning();
    for (const insightId of params.insightIds ?? []) {
      await db
        .insert(schema.dreamerLessonInsightsTable)
        .values({ lessonId: row.id, insightId });
    }
    for (const entry of params.entries ?? []) {
      await db
        .insert(schema.dreamerLessonEntriesTable)
        .values({ lessonId: row.id, ...entry });
    }
    return row.id;
  };
  const proposal = async (lessonIds: string[]) => {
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
      })
      .returning();
    for (const lessonId of lessonIds) {
      await db
        .insert(schema.dreamerProposalLessonsTable)
        .values({ proposalId: row.id, lessonId });
    }
    return row.id;
  };

  const mixedInsight = await insight([
    { recordId: aliceKept, entryId: "t0" },
    { recordId: aliceSkipped, entryId: "p0" },
  ]);
  const skippedInsight = await insight([
    { recordId: aliceSkipped, entryId: "t0" },
  ]);
  const proposals = {
    // Through a lesson's insight and a lesson's own entry.
    mixed: await proposal([
      await lesson({ insightIds: [mixedInsight] }),
      await lesson({ entries: [{ recordId: bobRecord, entryId: "p0" }] }),
    ]),
    onlySkipped: await proposal([
      await lesson({ insightIds: [skippedInsight] }),
    ]),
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

async function citations(proposalId: string) {
  const [row] = await db
    .select({ citations: schema.dreamerProposalsTable.citations })
    .from(schema.dreamerProposalsTable)
    .where(eq(schema.dreamerProposalsTable.id, proposalId));
  return row.citations;
}

async function expectReconciled(seeded: Seeded) {
  const { organizationId, alice, bob } = seeded;
  expect(await tombstones(organizationId)).toEqual([
    { userId: alice.id, pieceKey: "s1-c1", reason: "deleted" },
    { userId: alice.id, pieceKey: "s1-c2", reason: "skipped" },
  ]);
  const records = await db
    .select({ sessionId: schema.dreamerRecordsTable.sessionId })
    .from(schema.dreamerRecordsTable)
    .where(eq(schema.dreamerRecordsTable.organizationId, organizationId));
  expect(records.map((r) => r.sessionId).sort()).toEqual(["b1", "s1"]);

  const cite = (userId: string, pieceKey: string): DreamerCitation => ({
    pieceKey,
    userId,
    canonicalRepo: "github.com/acme/app",
    day: "2026-12-01",
    contentHash: null,
  });
  const byUser = (a: DreamerCitation, b: DreamerCitation) =>
    a.userId.localeCompare(b.userId);
  expect((await citations(seeded.proposals.mixed))?.sort(byUser)).toEqual(
    [cite(alice.id, "s1"), cite(bob.id, "b1")].sort(byUser),
  );
  expect(await citations(seeded.proposals.onlySkipped)).toEqual([]);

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
    { targetType: "insight", pieces: [{ userId: alice.id, pieceKey: "s1" }] },
    { targetType: "proposal", pieces: null },
  ]);
}

describe("dreamer evidence reconcile", () => {
  test("the migration's data steps reconcile a v1 organization, and a reconcile after them finds nothing to do", async ({
    makeOrganization,
    makeUser,
  }) => {
    const seeded = await seedV1({ makeOrganization, makeUser });

    await replayMigrationData();

    await expectReconciled(seeded);
    expect(await dreamerEvidence.reconcile(seeded.organizationId)).toEqual(
      NOTHING_TO_DO,
    );
  });

  test("dreamerEvidence.reconcile does the same, once", async ({
    makeOrganization,
    makeUser,
  }) => {
    const seeded = await seedV1({ makeOrganization, makeUser });
    const other = await seedV1({ makeOrganization, makeUser });

    expect(await dreamerEvidence.reconcile(seeded.organizationId)).toEqual({
      tombstonedDeleted: 1,
      tombstonedSkipped: 1,
      recordsRetracted: 1,
      proposalsSnapshotted: 2,
      labelsBackfilled: 1,
    });
    await expectReconciled(seeded);
    expect(await citations(other.proposals.mixed)).toBeNull();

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
    await db.insert(schema.dreamerRecordsTable).values({
      organizationId: seeded.organizationId,
      userId: seeded.alice.id,
      sessionId: "s1-c2",
      repo: "",
      project: "App",
      day: "2026-12-02",
      title: "again",
      promptsReviewed: 1,
      minerVersion: "v1",
    });

    expect(
      (await dreamerEvidence.reconcile(seeded.organizationId)).recordsRetracted,
    ).toBe(1);
  });
});

describe("dreamer_records delete trigger", () => {
  const recordOf = async (organizationId: string, userId: string) => {
    await db.insert(schema.dreamerRecordsTable).values({
      organizationId,
      userId,
      sessionId: "s9",
      repo: "",
      project: "p",
      day: "2026-12-01",
      title: "t",
      promptsReviewed: 1,
      minerVersion: "v1",
    });
    return and(
      eq(schema.dreamerRecordsTable.organizationId, organizationId),
      eq(schema.dreamerRecordsTable.sessionId, "s9"),
    );
  };

  test("deleting a record tombstones its piece", async ({
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await db
      .delete(schema.dreamerRecordsTable)
      .where(await recordOf(org.id, user.id));

    expect(await tombstones(org.id)).toEqual([
      { userId: user.id, pieceKey: "s9", reason: "deleted" },
    ]);
  });

  test("a superseding delete leaves no tombstone", async ({
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const where = await recordOf(org.id, user.id);
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local dreamer.supersede = 'on'`);
      await tx.delete(schema.dreamerRecordsTable).where(where);
    });

    expect(await tombstones(org.id)).toEqual([]);
  });

  test("deleting the person or the organization cascades without tombstones", async ({
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await recordOf(org.id, user.id);
    await db.delete(schema.usersTable).where(eq(schema.usersTable.id, user.id));
    expect(await tombstones(org.id)).toEqual([]);

    const other = await makeUser();
    await recordOf(org.id, other.id);
    await db
      .delete(schema.organizationsTable)
      .where(eq(schema.organizationsTable.id, org.id));
    expect(await tombstones(org.id)).toEqual([]);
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
      .values({ organizationId, what: "w" })
      .returning();
    await db.insert(schema.dreamerInsightEntriesTable).values(
      ["t0", "t1", "t2"].map((entryId) => ({
        insightId: insight.id,
        recordId: record.id,
        entryId,
      })),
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

  test("retracting a piece an unfinished run quotes drops the run's state and claim: its worker saves nothing more", async ({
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
    expect(
      await DreamerRunModel.saveState({
        id: run.id,
        claim: claimed.claim,
        state: quoting,
        records: [record.id],
      }),
    ).toBe(true);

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
    expect(
      await DreamerRunModel.saveState({
        id: run.id,
        claim: claimed.claim,
        state: quoting,
        records: [record.id],
      }),
    ).toBe(false);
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

    expect(
      await DreamerRunModel.saveState({
        id: run.id,
        claim: claimed.claim,
        state: loaded,
        records: [record.id],
      }),
    ).toBe(false);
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
