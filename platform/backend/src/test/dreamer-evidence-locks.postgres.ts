import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { eq } from "drizzle-orm";
import db, { initializeDatabase, schema } from "@/database";
import { dreamerEvidence } from "@/models/dreamer-evidence";
import DreamerRunModel from "@/models/dreamer-run";
import OrganizationModel from "@/models/organization";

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

test(
  "a retraction and a run's publication of the same record never deadlock",
  { timeout: 30_000 },
  async () => {
    assert.ok(
      new URL(process.env.ARCHESTRA_DATABASE_URL ?? "").pathname.endsWith(
        "_test",
      ),
      "A migrated disposable *_test database is required",
    );
    await initializeDatabase();
    const organization =
      await OrganizationModel.getOrCreateDefaultOrganization();
    const organizationId = organization.id;
    const userId = randomUUID();
    await db.insert(schema.usersTable).values({
      id: userId,
      name: "Dreamer lock test",
      email: `${userId}@example.com`,
    });
    const piece = { organizationId, userId, pieceKey: `s-${userId}` };
    await dreamerEvidence.publish({
      piece,
      record: {
        repo: "git@github.com:acme/app.git",
        project: "app",
        day: "2026-12-01",
        title: "t",
        promptsReviewed: 3,
        minerVersion: "test",
        tasks: [{ id: "t0", did: "deployed", skill: null, steps: "" }],
        problems: [],
      },
    });
    const [record] = await db
      .select({ id: schema.dreamerRecordsTable.id })
      .from(schema.dreamerRecordsTable)
      .where(eq(schema.dreamerRecordsTable.sessionId, piece.pieceKey));
    const run = await DreamerRunModel.create({
      organizationId,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    const claimed = await DreamerRunModel.claim(run.id);
    assert.ok(claimed);
    // The run's state quotes the record: a retraction must reach the run.
    assert.equal(
      await DreamerRunModel.saveState({
        id: run.id,
        claim: claimed.claim,
        state: {
          stage: "grouper",
          refs: { "s:t0": { recordId: record.id, entryId: "t0" } },
        },
        records: [record.id],
      }),
      true,
    );
    const insightId = randomUUID();

    // Holds the publication after it locked its run and before it links the
    // record, while the retraction comes in.
    const gate = await db.$client.connect();
    let publication: Promise<boolean> | undefined;
    let retraction: Promise<void> | undefined;
    try {
      await gate.query("BEGIN");
      await gate.query(
        "LOCK TABLE dreamer_insights IN SHARE ROW EXCLUSIVE MODE",
      );
      publication = DreamerRunModel.saveOutput({
        runId: run.id,
        claim: claimed.claim,
        organizationId,
        evidence: null,
        insights: [
          {
            key: insightId,
            id: insightId,
            existing: false,
            what: "Deploys need a login",
            entries: [{ recordId: record.id, entryId: "t0" }],
          },
        ],
        lessons: [],
        proposals: [
          {
            changeKind: "rule",
            scope: "personal",
            repo: null,
            target: "CLAUDE.md",
            body: { rule: "Log in before deploying." },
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
                contentHash: null,
                recordId: record.id,
              },
            ],
            lessonKeys: [],
          },
        ],
        state: { stage: "done" },
      });
      void publication.catch(() => {});
      await waitForLockWaiters(1);
      retraction = dreamerEvidence.retract({ ...piece, reason: "deleted" });
      void retraction.catch(() => {});
      // The retraction waits too: on the run the publication holds, or, in
      // the other lock order, a step later, which then deadlocks.
      await waitForLockWaiters(2);
      await gate.query("COMMIT");

      assert.equal(await publication, true);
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

after(async () => {
  await db.$client.end();
});
