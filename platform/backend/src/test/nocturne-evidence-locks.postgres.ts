import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { eq, inArray } from "drizzle-orm";
import db, { initializeDatabase, schema } from "@/database";
import { nocturneEvidence } from "@/models/nocturne-evidence";
import NocturneLabelModel from "@/models/nocturne-label";
import NocturneRunModel from "@/models/nocturne-run";
import OrganizationModel from "@/models/organization";
import { nocturneService } from "@/services/nocturne";
import {
  changeDecision,
  citation,
  claimedRun,
  finishedProposal,
  minedRecord,
  publishOver,
  readEvidence,
  runInsight,
} from "@/test/nocturne-evidence";
import { nocturnePromptHash } from "@/test/nocturne-prompt-hash";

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

type Person = {
  organizationId: string;
  userId: string;
  /** The person's own piece. */
  piece: { organizationId: string; userId: string; pieceKey: string };
  /** Runs to delete with the person. */
  runs: string[];
};

/**
 * A test of a person of the default organization, on a migrated `*_test`
 * database, who is deleted with their runs after it.
 */
function lockTest(name: string, body: (person: Person) => Promise<void>) {
  test(name, { timeout: 30_000 }, async () => {
    assert.ok(
      new URL(process.env.ARCHESTRA_DATABASE_URL ?? "").pathname.endsWith(
        "_test",
      ),
      "A migrated disposable *_test database is required",
    );
    await initializeDatabase();
    const organization =
      await OrganizationModel.getOrCreateDefaultOrganization();
    const userId = randomUUID();
    await db.insert(schema.usersTable).values({
      id: userId,
      name: "Nocturne lock test",
      email: `${userId}@example.com`,
    });
    const organizationId = organization.id;
    const runs: string[] = [];
    const piece = { organizationId, userId, pieceKey: `s-${userId}` };
    try {
      await body({ organizationId, userId, piece, runs });
    } finally {
      if (runs.length > 0) {
        await db
          .delete(schema.nocturneRunsTable)
          .where(inArray(schema.nocturneRunsTable.id, runs));
      }
      await db
        .delete(schema.usersTable)
        .where(eq(schema.usersTable.id, userId));
    }
  });
}

/**
 * The race: `first` starts and waits on what `hold` locks, `second` starts
 * and waits too, then both go on in the order Postgres gives them.
 */
async function race<A, B>(params: {
  hold: string;
  first: () => Promise<A>;
  second: () => Promise<B>;
}): Promise<[A, B]> {
  const gate = await db.$client.connect();
  try {
    await gate.query("BEGIN");
    await gate.query(params.hold);
    const first = params.first();
    void first.catch(() => {});
    await waitForLockWaiters(1);
    const second = params.second();
    void second.catch(() => {});
    await waitForLockWaiters(2);
    await gate.query("COMMIT");
    return await Promise.all([first, second]);
  } finally {
    await gate.query("ROLLBACK").catch(() => {});
    gate.release();
  }
}

/** Holds the writers that touch `table`. */
const lockTable = (table: string) =>
  `LOCK TABLE ${table} IN SHARE ROW EXCLUSIVE MODE`;

/** The person's published record, read by a claimed run. */
async function readByRun({ organizationId, piece, runs }: Person) {
  await publishOver({ piece, record: minedRecord() });
  const { records, evidence } = await readEvidence([piece]);
  const lease = await claimedRun(organizationId);
  runs.push(lease.id);
  return { recordId: records[piece.pieceKey], evidence, lease };
}

lockTest(
  "a retraction and a run's publication of the same record never deadlock",
  async (person) => {
    const { organizationId, userId, piece } = person;
    const { recordId, evidence, lease } = await readByRun(person);
    // The run's state quotes the record: a retraction must reach the run.
    await NocturneRunModel.saveState({
      ...lease,
      state: {
        stage: "grouper",
        refs: { "s:t0": { recordId, entryId: "t0" } },
      },
      records: [recordId],
    });
    const insight = runInsight({ entries: [{ recordId, entryId: "t0" }] });

    // The publication waits after it locked its run and before it links the
    // record, while the retraction comes in. The retraction waits too: on the
    // run the publication holds, or, in the other lock order, a step later,
    // which then deadlocks.
    await race({
      hold: lockTable("dreamer_insights"),
      first: () =>
        NocturneRunModel.saveOutput({
          lease,
          organizationId,
          evidence,
          insights: [insight],
          decisions: [
            changeDecision({
              target: "CLAUDE.md",
              citations: [{ ...citation(userId, piece.pieceKey), recordId }],
              insightIds: [insight.id],
            }),
          ],
          state: () => ({ stage: "done" }),
        }),
      second: () => nocturneEvidence.retract({ ...piece, reason: "deleted" }),
    });

    // The run published, and the retraction then took its piece out of it.
    const [done] = await db
      .select({ status: schema.nocturneRunsTable.status })
      .from(schema.nocturneRunsTable)
      .where(eq(schema.nocturneRunsTable.id, lease.id));
    assert.equal(done.status, "done");
    assert.deepEqual(
      await db
        .select({ id: schema.nocturneRecordsTable.id })
        .from(schema.nocturneRecordsTable)
        .where(eq(schema.nocturneRecordsTable.id, recordId)),
      [],
    );
    assert.deepEqual(
      await db
        .select({ id: schema.nocturneProposalsTable.id })
        .from(schema.nocturneProposalsTable)
        .where(eq(schema.nocturneProposalsTable.runId, lease.id)),
      [],
    );
  },
);

lockTest(
  "a cut of a session published while another cut of it is retracted is retracted with it",
  async ({ organizationId, userId, piece: { pieceKey: session } }) => {
    const prompt = (position: number) =>
      nocturnePromptHash({ sessionId: session, position, text: "p" });
    const piece = (pieceKey: string) => ({ organizationId, userId, pieceKey });
    await publishOver({
      piece: piece(`${session}-c1`),
      record: minedRecord({ promptHashes: [prompt(3), prompt(4)] }),
    });

    // The session cut anew as one piece stops before it writes its record,
    // having found nothing withdrawn; the earlier cut's owner deletes it.
    const [recut] = await race({
      hold: lockTable("dreamer_records"),
      first: () =>
        publishOver({
          piece: piece(session),
          record: minedRecord({ promptHashes: [0, 1, 2, 3, 4, 5].map(prompt) }),
        }),
      second: () =>
        nocturneEvidence.retract({
          ...piece(`${session}-c1`),
          reason: "deleted",
        }),
    });

    assert.equal(recut, "created");
    assert.deepEqual(
      await db
        .select({ sessionId: schema.nocturneRecordsTable.sessionId })
        .from(schema.nocturneRecordsTable)
        .where(eq(schema.nocturneRecordsTable.userId, userId)),
      [],
    );
  },
);

lockTest(
  "a record published over while a run publishes from it waits, then takes its changed entries out",
  async (person) => {
    const { organizationId, piece } = person;
    const { recordId, evidence, lease } = await readByRun(person);

    // The run stops after it found the record as it read it; its person's
    // CLI then sends the record anew, with the task told otherwise.
    const [, update] = await race({
      hold: lockTable("dreamer_insights"),
      first: () =>
        NocturneRunModel.saveOutput({
          lease,
          organizationId,
          evidence,
          insights: [runInsight({ entries: [{ recordId, entryId: "t0" }] })],
          decisions: [],
          state: () => ({ stage: "done" }),
        }),
      second: () =>
        publishOver({
          piece,
          record: minedRecord({
            tasks: [{ id: "t0", did: "a, again", skill: null, steps: "" }],
          }),
        }),
    });

    assert.equal(update, "updated");
    // The run linked the task as it read it; the new one is another entry.
    assert.deepEqual(
      await db
        .select({ entryId: schema.nocturneInsightEntriesTable.entryId })
        .from(schema.nocturneInsightEntriesTable)
        .where(eq(schema.nocturneInsightEntriesTable.recordId, recordId)),
      [],
    );
  },
);

lockTest(
  "a run started while a retraction is under way starts after it commits",
  async ({ organizationId, piece, runs }) => {
    await publishOver({ piece, record: minedRecord() });

    // The retraction stops at its tombstone, after its scan of the
    // organization's unfinished runs found none to scrub. A run that
    // started now would read the record before it goes.
    const finished: string[] = [];
    const [, run] = await race({
      hold: lockTable("dreamer_tombstones"),
      first: () =>
        nocturneEvidence
          .retract({ ...piece, reason: "deleted" })
          .then(() => finished.push("retraction")),
      second: () =>
        NocturneRunModel.create({
          organizationId,
          startedByUserId: null,
          pipelineVersion: "test",
        }).then((run) => {
          finished.push("run");
          return run;
        }),
    });
    runs.push(run.id);

    assert.deepEqual(finished, ["retraction", "run"]);
  },
);

lockTest(
  "a label set while a retraction takes its proposal waits for it, and is not kept",
  async ({ organizationId, userId, piece, runs }) => {
    await publishOver({ piece, record: minedRecord() });
    const { runId, proposalId } = await finishedProposal({
      organizationId,
      citations: [citation(userId, piece.pieceKey)],
    });
    runs.push(runId);

    // The retraction stops after it took the proposal and its labels, at
    // the curator trajectories, before it commits. Read now, the proposal
    // would still be there to label.
    const [, label] = await race({
      hold: lockTable("dreamer_curator_trajectories"),
      first: () => nocturneEvidence.retract({ ...piece, reason: "deleted" }),
      second: () =>
        NocturneLabelModel.upsert({
          organizationId,
          targetType: "proposal",
          targetId: proposalId,
          label: "bad",
          feedback: "Too generic.",
          userId,
        }),
    });

    assert.equal(label, null);
    assert.deepEqual(
      await db
        .select({ id: schema.nocturneLabelsTable.id })
        .from(schema.nocturneLabelsTable)
        .where(eq(schema.nocturneLabelsTable.targetId, proposalId)),
      [],
    );
  },
);

lockTest(
  "a failure the computer reports late never replaces the done apply it raced",
  async ({ organizationId, userId, piece, runs }) => {
    const { runId, proposalId } = await finishedProposal({
      organizationId,
      citations: [citation(userId, piece.pieceKey)],
      target: "~/.claude/CLAUDE.md",
    });
    runs.push(runId);
    // The click on Apply: the apply waits for the computer.
    await db.insert(schema.nocturneAppliesTable).values({
      organizationId,
      proposalId,
      sink: "archestra_cli",
      state: "running",
      userId,
    });

    // Both reports reach the apply while it is still running: the success
    // first, then the failure.
    const caller = { organizationId, userId };
    await race({
      hold: `SELECT 1 FROM dreamer_applies WHERE proposal_id = '${proposalId}' FOR UPDATE`,
      first: () =>
        nocturneService.saveDeviceApply({
          caller,
          id: proposalId,
          result: { state: "done", error: null },
        }),
      second: () =>
        nocturneService.saveDeviceApply({
          caller,
          id: proposalId,
          result: { state: "failed", error: "Gone" },
        }),
    });

    const [apply] = await db
      .select({ state: schema.nocturneAppliesTable.state })
      .from(schema.nocturneAppliesTable)
      .where(eq(schema.nocturneAppliesTable.proposalId, proposalId));
    assert.equal(apply.state, "done");
  },
);

after(async () => {
  await db.$client.end();
});
