import type { NocturneTriage } from "@archestra/shared/nocturne";
import { eq } from "drizzle-orm";
import { schema } from "@/database";
import { nocturneTransaction } from "@/models/nocturne-write";
import { describe, expect, test } from "@/test";
import {
  NOCTURNE_TEST_REPO,
  useNocturneTestApp,
} from "@/test/nocturne-route-app";

describe("GET /api/nocturne/records", () => {
  const ctx = useNocturneTestApp();

  const list = (user: { id: string }, query = "") =>
    ctx.app.inject({
      method: "GET",
      url: `/api/nocturne/records${query}`,
      headers: ctx.as(user),
    });

  test("lists the caller's records, newest day first, without their entries", async () => {
    await ctx.publish(ctx.alice, [
      { sessionId: "older", day: "2026-11-30" },
      { sessionId: "newer", day: "2026-12-02" },
    ]);

    const response = await list(ctx.alice);

    expect(response.statusCode, response.body).toBe(200);
    const { data, pagination } = response.json();
    expect(
      data.map((record: { sessionId: string }) => record.sessionId),
    ).toEqual(["newer", "older"]);
    expect(data[0]).toMatchObject({
      userId: ctx.alice.id,
      userName: "Alice",
      repo: NOCTURNE_TEST_REPO,
      day: "2026-12-02",
    });
    expect(data[0]).toMatchObject({ taskCount: 1, problemCount: 1 });
    expect(data[0]).not.toHaveProperty("tasks");
    expect(data[0]).not.toHaveProperty("skipped");
    expect(pagination).toMatchObject({ total: 2, currentPage: 1 });
  });

  test("a person does not see another person's record", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    const id = await ctx.recordId(ctx.alice, "s1");

    // Records are their person's only, an admin's included.
    for (const user of [ctx.bob, ctx.carol, ctx.admin]) {
      expect((await list(user)).json().data).toEqual([]);
    }
    const read = await ctx.app.inject({
      method: "GET",
      url: `/api/nocturne/records/${id}`,
      headers: ctx.as(ctx.bob),
    });
    expect(read.statusCode).toBe(404);
  });

  test("the list counts each record's tasks and problems", async () => {
    await ctx.publish(ctx.alice, [
      {
        sessionId: "s1",
        tasks: [
          { id: "t0", did: "Wrote the test", skill: null, steps: "" },
          { id: "t1", did: "Ran it", skill: null, steps: "" },
        ],
        problems: [],
      },
    ]);

    const [record] = (await list(ctx.alice)).json().data;
    expect(record).toMatchObject({ taskCount: 2, problemCount: 0 });
  });

  test("each task and problem of a record names the insight it is in", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    const id = await ctx.recordId(ctx.alice, "s1");
    const insightId = await ctx.makeInsight({
      runId: await ctx.makeRun(),
      what: "CI images drift",
      entries: [{ recordId: id, entryId: "t0" }],
    });

    const response = await ctx.app.inject({
      method: "GET",
      url: `/api/nocturne/records/${id}`,
      headers: ctx.as(ctx.alice),
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      tasks: [
        { id: "t0", insight: { id: insightId, what: "CI images drift" } },
      ],
      problems: [{ id: "p0", insight: null }],
    });
  });

  test("a record reads with its tasks and problems for its person", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    const id = await ctx.recordId(ctx.alice, "s1");

    const response = await ctx.app.inject({
      method: "GET",
      url: `/api/nocturne/records/${id}`,
      headers: ctx.as(ctx.alice),
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      id,
      sessionId: "s1",
      tasks: [{ id: "t0", did: "Fixed the flaky build", skill: "ci-debug" }],
      problems: [{ id: "p0", quote: "why is it so slow again", skill: null }],
      triage: null,
    });
  });

  test("a record reads with the triage its review had", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    const id = await ctx.recordId(ctx.alice, "s1");
    const triage: NocturneTriage = {
      provider: "jev",
      model: "jev-1.16.0",
      specVersion: "nocturne-triage/2",
      renderVersion: "r1",
      skipThreshold: 0.25,
      contentHash: "c1",
      outcome: { kind: "low_signal" },
      probabilities: { friction: 0.1, chore: 0.05, setup: 0, sensitive: 0.01 },
      cost: { latencyMs: 40, inputTokens: 900, outputTokens: 0, costUsd: null },
    };
    await nocturneTransaction((tx) =>
      tx
        .update(schema.nocturneRecordsTable)
        .set({ triage })
        .where(eq(schema.nocturneRecordsTable.id, id)),
    );

    const response = await ctx.app.inject({
      method: "GET",
      url: `/api/nocturne/records/${id}`,
      headers: ctx.as(ctx.alice),
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().triage).toEqual(triage);
  });
});
