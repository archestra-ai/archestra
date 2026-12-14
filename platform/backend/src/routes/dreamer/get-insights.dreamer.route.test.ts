import { describe, expect, test } from "@/test";
import { useDreamerTestApp } from "@/test/dreamer-route-app";

describe("GET /api/dreamer/insights", () => {
  const ctx = useDreamerTestApp();

  const get = (user: { id: string }, url: string) =>
    ctx.app.inject({ method: "GET", url, headers: ctx.as(user) });

  test("an insight from one repo is a team insight; from several, personal", async () => {
    await ctx.send(ctx.alice, [
      { sessionId: "s1", repo: "archestra" },
      { sessionId: "s2", repo: "docs" },
    ]);
    const s1 = await ctx.recordId(ctx.alice, "s1");
    const s2 = await ctx.recordId(ctx.alice, "s2");
    const runId = await ctx.makeRun();
    const team = await ctx.makeInsight({
      runId,
      entries: [{ recordId: s1, entryId: "t0" }],
    });
    const personal = await ctx.makeInsight({
      runId,
      entries: [
        { recordId: s1, entryId: "p0" },
        { recordId: s2, entryId: "p0" },
      ],
    });

    const mine = await get(ctx.alice, `/api/dreamer/insights?runId=${runId}`);
    expect(mine.statusCode, mine.body).toBe(200);
    expect(
      Object.fromEntries(
        mine
          .json()
          .map((item: { id: string; scope: string }) => [item.id, item.scope]),
      ),
    ).toEqual({ [team]: "team", [personal]: "personal" });

    const carols = await get(ctx.carol, "/api/dreamer/insights");
    expect(carols.json().map((item: { id: string }) => item.id)).toEqual([
      team,
    ]);
    expect(
      (await get(ctx.carol, `/api/dreamer/insights/${personal}`)).statusCode,
    ).toBe(404);
  });

  test("an insight shows a teammate's entries to a teammate, and nothing to anyone else", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    const insightId = await ctx.makeInsight({
      runId: await ctx.makeRun(),
      entries: [
        { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "p0" },
      ],
    });

    const carols = await get(ctx.carol, `/api/dreamer/insights/${insightId}`);
    expect(carols.statusCode, carols.body).toBe(200);
    expect(carols.json().entries).toEqual([
      expect.objectContaining({
        kind: "problem",
        quote: "why is it so slow again",
        userName: "Alice",
      }),
    ]);
    expect(
      (await get(ctx.bob, `/api/dreamer/insights/${insightId}`)).statusCode,
    ).toBe(404);
  });

  test("a run lists the insights it touched", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    const record = await ctx.recordId(ctx.alice, "s1");
    const first = await ctx.makeRun();
    const second = await ctx.makeRun();
    const insightId = await ctx.makeInsight({
      runId: first,
      entries: [{ recordId: record, entryId: "t0" }],
    });

    expect(
      (await get(ctx.alice, `/api/dreamer/insights?runId=${first}`)).json(),
    ).toHaveLength(1);
    expect(
      (await get(ctx.alice, `/api/dreamer/insights?runId=${second}`)).json(),
    ).toEqual([]);
    expect((await get(ctx.alice, "/api/dreamer/insights")).json()[0].id).toBe(
      insightId,
    );
  });
});
