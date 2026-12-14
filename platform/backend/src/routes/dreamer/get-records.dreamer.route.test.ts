import { describe, expect, test } from "@/test";
import { useDreamerTestApp } from "@/test/dreamer-route-app";

describe("GET /api/dreamer/records", () => {
  const ctx = useDreamerTestApp();

  const list = (user: { id: string }, query = "") =>
    ctx.app.inject({
      method: "GET",
      url: `/api/dreamer/records${query}`,
      headers: ctx.as(user),
    });

  test("lists the caller's records, newest day first, without their entries", async () => {
    await ctx.send(ctx.alice, [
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
      repo: "archestra",
      day: "2026-12-02",
    });
    expect(data[0]).toMatchObject({ taskCount: 1, problemCount: 1 });
    expect(data[0]).not.toHaveProperty("tasks");
    expect(data[0]).not.toHaveProperty("skipped");
    expect(pagination).toMatchObject({ total: 2, currentPage: 1 });
  });

  test("a person does not see another person's record", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    const id = await ctx.recordId(ctx.alice, "s1");

    expect((await list(ctx.bob)).json().data).toEqual([]);
    // A teammate does not see it either: records are their person's only.
    expect((await list(ctx.carol)).json().data).toEqual([]);
    const read = await ctx.app.inject({
      method: "GET",
      url: `/api/dreamer/records/${id}`,
      headers: ctx.as(ctx.bob),
    });
    expect(read.statusCode).toBe(404);
  });

  test("all=true lists everyone's records only for dreamer:admin", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);

    expect((await list(ctx.bob, "?all=true")).json().data).toEqual([]);
    expect((await list(ctx.admin)).json().data).toEqual([]);
    const all = (await list(ctx.admin, "?all=true")).json().data;
    expect(all).toHaveLength(1);
    expect(all[0].userId).toBe(ctx.alice.id);
  });

  test("the list counts each record's tasks and problems", async () => {
    await ctx.send(ctx.alice, [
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
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    const id = await ctx.recordId(ctx.alice, "s1");
    const insightId = await ctx.makeInsight({
      runId: await ctx.makeRun(),
      what: "CI images drift",
      entries: [{ recordId: id, entryId: "t0" }],
    });

    for (const user of [ctx.alice, ctx.admin]) {
      const response = await ctx.app.inject({
        method: "GET",
        url: `/api/dreamer/records/${id}`,
        headers: ctx.as(user),
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        tasks: [
          { id: "t0", insight: { id: insightId, what: "CI images drift" } },
        ],
        problems: [{ id: "p0", insight: null }],
      });
    }
  });

  test("a record reads with its tasks and problems, for its person and for an admin", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    const id = await ctx.recordId(ctx.alice, "s1");

    for (const user of [ctx.alice, ctx.admin]) {
      const response = await ctx.app.inject({
        method: "GET",
        url: `/api/dreamer/records/${id}`,
        headers: ctx.as(user),
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        id,
        sessionId: "s1",
        tasks: [{ id: "t0", did: "Fixed the flaky build", skill: "ci-debug" }],
        problems: [{ id: "p0", quote: "why is it so slow again", skill: null }],
      });
    }
  });
});
