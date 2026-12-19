import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import DreamerRunModel from "@/models/dreamer-run";
import { dreamerTransaction } from "@/models/dreamer-write";
import { describe, expect, test } from "@/test";
import { useDreamerTestApp } from "@/test/dreamer-route-app";

describe("POST /api/dreamer/clean", () => {
  const ctx = useDreamerTestApp();

  const clean = (user: { id: string }, payload: { records: boolean }) =>
    ctx.app.inject({
      method: "POST",
      url: "/api/dreamer/clean",
      headers: ctx.as(user),
      payload,
    });
  const label = (targetType: "insight" | "proposal", targetId: string) =>
    ctx.app.inject({
      method: "PUT",
      url: "/api/dreamer/labels",
      headers: ctx.as(ctx.alice),
      payload: { targetType, targetId, label: "good" },
    });

  test("only an organization admin may, and not while a run is in progress", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.makeRun();
    const everything = { records: true };

    for (const user of [ctx.alice, ctx.member]) {
      expect((await clean(user, everything)).statusCode).toBe(403);
    }
    const running = await ctx.makeRun("running");
    expect((await clean(ctx.admin, everything)).statusCode).toBe(409);
    expect(await db.$count(schema.dreamerRunsTable)).toBe(2);
    expect(await db.$count(schema.dreamerRecordsTable)).toBe(1);

    await DreamerRunModel.stop(running);
    const cleaned = await clean(ctx.admin, everything);

    expect(cleaned.statusCode, cleaned.body).toBe(200);
    expect(await db.$count(schema.dreamerRunsTable)).toBe(0);
    expect(await db.$count(schema.dreamerRecordsTable)).toBe(0);
  });

  test("all runs go with their insights, proposals and labels; the records stay", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    const recordId = await ctx.recordId(ctx.alice, "s1");
    const runId = await ctx.makeRun();
    const insightId = await ctx.makeInsight({
      runId,
      entries: [{ recordId, entryId: "t0" }],
    });
    const proposalId = await ctx.makeProposal({
      runId,
      scope: "team",
      insightIds: [insightId],
    });
    await label("insight", insightId);
    await label("proposal", proposalId);
    expect(await db.$count(schema.dreamerLabelsTable)).toBe(2);

    expect((await clean(ctx.admin, { records: false })).statusCode).toBe(200);

    for (const table of [
      schema.dreamerRunsTable,
      schema.dreamerInsightsTable,
      schema.dreamerInsightEntriesTable,
      schema.dreamerProposalsTable,
      schema.dreamerLabelsTable,
    ]) {
      expect(await db.$count(table)).toBe(0);
    }
    expect(await db.$count(schema.dreamerRecordsTable)).toBe(1);
  });

  test("another organization's runs and records stay", async ({
    makeOrganization,
  }) => {
    const other = await makeOrganization();
    await DreamerRunModel.create({
      organizationId: other.id,
      startedByUserId: null,
      pipelineVersion: "4f2c9a1",
    });
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await dreamerTransaction((tx) =>
      tx.update(schema.dreamerRecordsTable).set({ organizationId: other.id }),
    );

    expect((await clean(ctx.admin, { records: true })).statusCode).toBe(200);

    expect(await db.$count(schema.dreamerRunsTable)).toBe(1);
    expect(await db.$count(schema.dreamerRecordsTable)).toBe(1);
  });

  test("the sessions of cleaned records are mined again, but not those taken back or private", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }, { sessionId: "s2" }]);
    const takenBack = await ctx.recordId(ctx.alice, "s2");
    await ctx.app.inject({
      method: "DELETE",
      url: `/api/dreamer/records/${takenBack}`,
      headers: ctx.as(ctx.alice),
    });
    const sessions = schema.codingSessionsTable;
    const reviewed = { checkpoint: {}, record: {}, skipped: null };
    const isPrivate = { checkpoint: null, record: null, skipped: "private" };
    await db.insert(sessions).values({
      organizationId: ctx.organizationId,
      userId: ctx.alice.id,
      clientId: "claude-code",
      sessionId: "s1",
      repo: "",
      project: "no repo",
      title: "",
      files: [],
      minerState: {
        minerVersion: "0.1.0",
        pieces: { s1: reviewed, "s1-c1": isPrivate },
      } as never,
    });

    expect((await clean(ctx.admin, { records: true })).statusCode).toBe(200);

    expect(await db.$count(schema.dreamerRecordsTable)).toBe(0);
    // Only the one its person deleted: a cleaned record leaves none.
    expect(await db.select().from(schema.dreamerTombstonesTable)).toMatchObject(
      [{ pieceKey: "s2" }],
    );
    const [session] = await db.select().from(sessions);
    expect(session.minerState).toEqual({
      minerVersion: "0.1.0",
      pieces: {
        s1: { checkpoint: null, record: null, skipped: null },
        "s1-c1": isPrivate,
      },
    });
  });

  test("a record already taken back with its session stays taken back", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1-c1" }, { sessionId: "s2" }]);
    // The whole session was taken back, and this cut's record is still there.
    await db.insert(schema.dreamerTombstonesTable).values({
      organizationId: ctx.organizationId,
      userId: ctx.alice.id,
      pieceKey: "s1",
      reason: "deleted",
      direct: true,
      promptHashes: null,
    });

    expect((await clean(ctx.admin, { records: true })).statusCode).toBe(200);

    expect(await db.$count(schema.dreamerRecordsTable)).toBe(0);
    const left = await db.select().from(schema.dreamerTombstonesTable);
    expect(left.map(({ pieceKey }) => pieceKey).sort()).toEqual([
      "s1",
      "s1-c1",
    ]);
  });

  test("a task deletes the Miner batches the deleted runs left", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const runId = await ctx.makeRun("failed");
    const key = await makeLlmProviderApiKey(
      ctx.organizationId,
      (await makeSecret()).id,
      { provider: "openrouter" },
    );
    await db.insert(schema.dreamerMinerBatchesTable).values({
      id: crypto.randomUUID(),
      batchId: "batch-1",
      organizationId: ctx.organizationId,
      runId,
      llmApiKeyId: key.id,
      account: "account",
      models: [],
      customIds: [],
      sentAt: new Date(),
    });

    expect((await clean(ctx.admin, { records: false })).statusCode).toBe(200);

    expect(
      await db.select().from(schema.dreamerMinerBatchesTable),
    ).toMatchObject([{ batchId: "batch-1", runId: null }]);
    expect(
      await db
        .select()
        .from(schema.tasksTable)
        .where(eq(schema.tasksTable.taskType, "dreamer_run_v2")),
    ).toMatchObject([
      { status: "pending", payload: { organizationId: ctx.organizationId } },
    ]);
  });
});
