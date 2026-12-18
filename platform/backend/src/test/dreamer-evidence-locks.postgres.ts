import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { eq } from "drizzle-orm";
import db, { initializeDatabase, schema } from "@/database";
import {
  type DreamerPublishedRecord,
  dreamerEvidence,
  dreamerPromptHash,
} from "@/models/dreamer-evidence";
import DreamerLabelModel from "@/models/dreamer-label";
import DreamerRunModel from "@/models/dreamer-run";
import OrganizationModel from "@/models/organization";
import { dreamerService } from "@/services/dreamer";
import { publishOver } from "@/test/dreamer-evidence";
import { dreamerProposalBody } from "@/test/dreamer-proposal-body";

/** At least `count` other backends wait on a lock. */
async function waitForLockWaiters(count: number) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await db.$client.query(
      `SELECT 1 FROM pg_stat_activity
       WHERE datname = current_database() AND pid <> pg_backend_pid()
         AND wait_event_type = 'Lock'`,
    );
    if ((result.rowCount ?? 0) >= count) return;
    await delay(10);
  }
  throw new Error(`Expected ${count} database operations waiting on a lock`);
}

/** A person of the default organization, on a migrated `*_test` database. */
async function person() {
  assert.ok(
    new URL(process.env.ARCHESTRA_DATABASE_URL ?? "").pathname.endsWith(
      "_test",
    ),
    "A migrated disposable *_test database is required",
  );
  await initializeDatabase();
  const organization = await OrganizationModel.getOrCreateDefaultOrganization();
  const userId = randomUUID();
  await db.insert(schema.usersTable).values({
    id: userId,
    name: "Dreamer lock test",
    email: `${userId}@example.com`,
  });
  return { organizationId: organization.id, userId };
}

const RECORD: DreamerPublishedRecord = {
  repo: "git@github.com:acme/app.git",
  project: "app",
  day: "2026-12-01",
  title: "t",
  promptsReviewed: 3,
  minerVersion: "test",
  tasks: [{ id: "t0", did: "deployed", skill: null, steps: "" }],
  problems: [],
  friction: 0,
  promptHashes: [],
};

/** A personal rule of a finished run, citing only the person's piece. */
async function finishedProposal(params: {
  organizationId: string;
  userId: string;
  pieceKey: string;
  target: string;
}) {
  const { organizationId, userId, pieceKey } = params;
  const run = await DreamerRunModel.create({
    organizationId,
    startedByUserId: null,
    pipelineVersion: "test",
  });
  await db
    .update(schema.dreamerRunsTable)
    .set({ status: "done" })
    .where(eq(schema.dreamerRunsTable.id, run.id));
  const [proposal] = await db
    .insert(schema.dreamerProposalsTable)
    .values({
      organizationId,
      runId: run.id,
      changeKind: "rule",
      scope: "personal",
      repo: null,
      target: params.target,
      body: dreamerProposalBody(),
      sessionsN: 1,
      sessionsM: 1,
      citations: [
        {
          pieceKey,
          userId,
          canonicalRepo: "github.com/acme/app",
          day: "2026-12-01",
        },
      ],
    })
    .returning({ id: schema.dreamerProposalsTable.id });
  return { runId: run.id, proposalId: proposal.id };
}

/** Holds the writers that touch `table` until `release` commits. */
async function holdTable(table: string) {
  const client = await db.$client.connect();
  await client.query("BEGIN");
  await client.query(`LOCK TABLE ${table} IN SHARE ROW EXCLUSIVE MODE`);
  return {
    release: () => client.query("COMMIT"),
    end: async () => {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    },
  };
}

test(
  "a retraction and a run's publication of the same record never deadlock",
  { timeout: 30_000 },
  async () => {
    const { organizationId, userId } = await person();
    const piece = { organizationId, userId, pieceKey: `s-${userId}` };
    await publishOver({ piece, record: RECORD });
    const [record] = await db
      .select({ id: schema.dreamerRecordsTable.id })
      .from(schema.dreamerRecordsTable)
      .where(eq(schema.dreamerRecordsTable.sessionId, piece.pieceKey));
    const { version } = await dreamerEvidence.read({
      piece,
      promptHashes: null,
    });
    const run = await DreamerRunModel.create({
      organizationId,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    const claimed = await DreamerRunModel.claim(run.id);
    assert.ok(claimed);
    // The run's state quotes the record: a retraction must reach the run.
    const lease = { id: run.id, claim: claimed.claim };
    await DreamerRunModel.saveState({
      ...lease,
      state: {
        stage: "grouper",
        refs: { "s:t0": { recordId: record.id, entryId: "t0" } },
      },
      records: [record.id],
    });
    const insightId = randomUUID();

    // Holds the publication after it locked its run and before it links the
    // record, while the retraction comes in.
    const gate = await db.$client.connect();
    let publication: Promise<void> | undefined;
    let retraction: Promise<unknown> | undefined;
    try {
      await gate.query("BEGIN");
      await gate.query(
        "LOCK TABLE dreamer_insights IN SHARE ROW EXCLUSIVE MODE",
      );
      publication = DreamerRunModel.saveOutput({
        lease,
        organizationId,
        evidence: { [record.id]: version },
        insights: [
          {
            id: insightId,
            existing: false,
            what: "Deploys need a login",
            kind: "problem",
            description: "",
            quotes: [],
            revised: false,
            entries: [{ recordId: record.id, entryId: "t0" }],
          },
        ],
        decisions: [
          {
            kind: "change",
            changeKind: "rule",
            scope: "personal",
            repo: null,
            target: "CLAUDE.md",
            body: dreamerProposalBody(),
            sessionsN: 1,
            sessionsM: 1,
            fingerprint: "f",
            intentKey: "i",
            citations: [
              {
                pieceKey: piece.pieceKey,
                userId,
                canonicalRepo: "github.com/acme/app",
                day: "2026-12-01",
                recordId: record.id,
              },
            ],
            insightIds: [insightId],
          },
        ],
        state: () => ({ stage: "done" }),
      });
      void publication.catch(() => {});
      await waitForLockWaiters(1);
      retraction = dreamerEvidence.retract({ ...piece, reason: "deleted" });
      void retraction.catch(() => {});
      // The retraction waits too: on the run the publication holds, or, in
      // the other lock order, a step later, which then deadlocks.
      await waitForLockWaiters(2);
      await gate.query("COMMIT");

      await publication;
      await retraction;
    } finally {
      await gate.query("ROLLBACK").catch(() => {});
      gate.release();
    }

    // The run published, and the retraction then took its piece out of it.
    const [done] = await db
      .select({ status: schema.dreamerRunsTable.status })
      .from(schema.dreamerRunsTable)
      .where(eq(schema.dreamerRunsTable.id, run.id));
    assert.equal(done.status, "done");
    assert.deepEqual(
      await db
        .select({ id: schema.dreamerRecordsTable.id })
        .from(schema.dreamerRecordsTable)
        .where(eq(schema.dreamerRecordsTable.id, record.id)),
      [],
    );
    assert.deepEqual(
      await db
        .select({ id: schema.dreamerProposalsTable.id })
        .from(schema.dreamerProposalsTable)
        .where(eq(schema.dreamerProposalsTable.runId, run.id)),
      [],
    );
    await db.delete(schema.usersTable).where(eq(schema.usersTable.id, userId));
  },
);

test(
  "a cut of a session published while another cut of it is retracted is retracted with it",
  { timeout: 30_000 },
  async () => {
    const { organizationId, userId } = await person();
    const session = `s-${userId}`;
    const prompt = (position: number) =>
      dreamerPromptHash({ sessionId: session, position, text: "p" });
    const piece = (pieceKey: string) => ({ organizationId, userId, pieceKey });
    await publishOver({
      piece: piece(`${session}-c1`),
      record: { ...RECORD, promptHashes: [prompt(3), prompt(4)] },
    });

    // The session cut anew as one piece stops before it writes its record,
    // having found nothing withdrawn; the earlier cut's owner deletes it.
    const held = await holdTable("dreamer_records");
    try {
      const recut = publishOver({
        piece: piece(session),
        record: { ...RECORD, promptHashes: [0, 1, 2, 3, 4, 5].map(prompt) },
      });
      void recut.catch(() => {});
      await waitForLockWaiters(1);
      const retraction = dreamerEvidence.retract({
        ...piece(`${session}-c1`),
        reason: "deleted",
      });
      void retraction.catch(() => {});
      await waitForLockWaiters(2);
      await held.release();

      assert.equal(await recut, "created");
      await retraction;
    } finally {
      await held.end();
    }

    assert.deepEqual(
      await db
        .select({ sessionId: schema.dreamerRecordsTable.sessionId })
        .from(schema.dreamerRecordsTable)
        .where(eq(schema.dreamerRecordsTable.userId, userId)),
      [],
    );
    await db.delete(schema.usersTable).where(eq(schema.usersTable.id, userId));
  },
);

test(
  "a record published over while a run publishes from it waits, then takes its changed entries out",
  { timeout: 30_000 },
  async () => {
    const { organizationId, userId } = await person();
    const piece = { organizationId, userId, pieceKey: `s-${userId}` };
    await publishOver({ piece, record: RECORD });
    const [record] = await db
      .select({ id: schema.dreamerRecordsTable.id })
      .from(schema.dreamerRecordsTable)
      .where(eq(schema.dreamerRecordsTable.userId, userId));
    const { version } = await dreamerEvidence.read({
      piece,
      promptHashes: null,
    });
    const run = await DreamerRunModel.create({
      organizationId,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    const claimed = await DreamerRunModel.claim(run.id);
    assert.ok(claimed);
    const insightId = randomUUID();

    // The run stops after it found the record as it read it; its person's
    // CLI then sends the record anew, with the task told otherwise.
    const held = await holdTable("dreamer_insights");
    try {
      const publication = DreamerRunModel.saveOutput({
        lease: { id: run.id, claim: claimed.claim },
        organizationId,
        evidence: { [record.id]: version },
        insights: [
          {
            id: insightId,
            existing: false,
            what: "Deploys need a login",
            kind: "problem",
            description: "",
            quotes: [],
            revised: false,
            entries: [{ recordId: record.id, entryId: "t0" }],
          },
        ],
        decisions: [],
        state: () => ({ stage: "done" }),
      });
      void publication.catch(() => {});
      await waitForLockWaiters(1);
      const update = publishOver({
        piece,
        record: {
          ...RECORD,
          tasks: [{ id: "t0", did: "deployed twice", skill: null, steps: "" }],
        },
      });
      void update.catch(() => {});
      await waitForLockWaiters(2);
      await held.release();

      await publication;
      assert.equal(await update, "updated");
    } finally {
      await held.end();
    }

    // The run linked the task as it read it; the new one is another entry.
    assert.deepEqual(
      await db
        .select({ entryId: schema.dreamerInsightEntriesTable.entryId })
        .from(schema.dreamerInsightEntriesTable)
        .where(eq(schema.dreamerInsightEntriesTable.recordId, record.id)),
      [],
    );
    await db.delete(schema.usersTable).where(eq(schema.usersTable.id, userId));
  },
);

test(
  "a run started while a retraction is under way starts after it commits",
  { timeout: 30_000 },
  async () => {
    const { organizationId, userId } = await person();
    const piece = { organizationId, userId, pieceKey: `s-${userId}` };
    await publishOver({ piece, record: RECORD });

    // The retraction stops at its tombstone, after its scan of the
    // organization's unfinished runs found none to scrub.
    const held = await holdTable("dreamer_tombstones");
    const finished: string[] = [];
    let runId: string | undefined;
    try {
      const retraction = dreamerEvidence
        .retract({ ...piece, reason: "deleted" })
        .then(() => finished.push("retraction"));
      void retraction.catch(() => {});
      await waitForLockWaiters(1);
      const started = DreamerRunModel.create({
        organizationId,
        startedByUserId: null,
        pipelineVersion: "test",
      }).then((run) => {
        finished.push("run");
        return run;
      });
      void started.catch(() => {});
      // A run that started now would read the record before it goes.
      await waitForLockWaiters(2);
      await held.release();

      const [, run] = await Promise.all([retraction, started]);
      runId = run.id;
    } finally {
      await held.end();
    }

    assert.deepEqual(finished, ["retraction", "run"]);
    if (runId) {
      await db
        .delete(schema.dreamerRunsTable)
        .where(eq(schema.dreamerRunsTable.id, runId));
    }
    await db.delete(schema.usersTable).where(eq(schema.usersTable.id, userId));
  },
);

test(
  "a label set while a retraction takes its proposal waits for it, and is not kept",
  { timeout: 30_000 },
  async () => {
    const { organizationId, userId } = await person();
    const piece = { organizationId, userId, pieceKey: `s-${userId}` };
    await publishOver({ piece, record: RECORD });
    const { runId, proposalId } = await finishedProposal({
      ...piece,
      target: "CLAUDE.md",
    });

    // The retraction stops after it took the proposal and its labels, at
    // the curator trajectories, before it commits.
    const held = await holdTable("dreamer_curator_trajectories");
    try {
      const retraction = dreamerEvidence.retract({
        ...piece,
        reason: "deleted",
      });
      void retraction.catch(() => {});
      await waitForLockWaiters(1);
      const label = DreamerLabelModel.upsert({
        organizationId,
        targetType: "proposal",
        targetId: proposalId,
        label: "bad",
        feedback: "Too generic.",
        userId,
      });
      void label.catch(() => {});
      // Read now, the proposal would still be there to label.
      await waitForLockWaiters(2);
      await held.release();

      await retraction;
      assert.equal(await label, null);
    } finally {
      await held.end();
    }

    assert.deepEqual(
      await db
        .select({ id: schema.dreamerLabelsTable.id })
        .from(schema.dreamerLabelsTable)
        .where(eq(schema.dreamerLabelsTable.targetId, proposalId)),
      [],
    );
    await db
      .delete(schema.dreamerRunsTable)
      .where(eq(schema.dreamerRunsTable.id, runId));
    await db.delete(schema.usersTable).where(eq(schema.usersTable.id, userId));
  },
);

test(
  "a failure the computer reports late never replaces the done apply it raced",
  { timeout: 30_000 },
  async () => {
    const { organizationId, userId } = await person();
    const { runId, proposalId } = await finishedProposal({
      organizationId,
      userId,
      pieceKey: `s-${userId}`,
      target: "~/.claude/CLAUDE.md",
    });
    // The click on Apply: the apply waits for the computer.
    await db.insert(schema.dreamerAppliesTable).values({
      organizationId,
      proposalId,
      sink: "archestra_cli",
      state: "running",
      userId,
    });

    // Both reports reach the apply while it is still running: the success
    // first, then the failure.
    const gate = await db.$client.connect();
    try {
      await gate.query("BEGIN");
      await gate.query(
        "SELECT 1 FROM dreamer_applies WHERE proposal_id = $1 FOR UPDATE",
        [proposalId],
      );
      const caller = { organizationId, userId };
      const done = dreamerService.saveDeviceApply({
        caller,
        id: proposalId,
        result: { state: "done", error: null },
      });
      void done.catch(() => {});
      await waitForLockWaiters(1);
      const failed = dreamerService.saveDeviceApply({
        caller,
        id: proposalId,
        result: { state: "failed", error: "Gone" },
      });
      void failed.catch(() => {});
      await waitForLockWaiters(2);
      await gate.query("COMMIT");

      await Promise.all([done, failed]);
    } finally {
      await gate.query("ROLLBACK").catch(() => {});
      gate.release();
    }

    const [apply] = await db
      .select({ state: schema.dreamerAppliesTable.state })
      .from(schema.dreamerAppliesTable)
      .where(eq(schema.dreamerAppliesTable.proposalId, proposalId));
    assert.equal(apply.state, "done");
    await db
      .delete(schema.dreamerRunsTable)
      .where(eq(schema.dreamerRunsTable.id, runId));
    await db.delete(schema.usersTable).where(eq(schema.usersTable.id, userId));
  },
);

after(async () => {
  await db.$client.end();
});
