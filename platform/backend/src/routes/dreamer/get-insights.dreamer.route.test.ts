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

  /**
   * One team insight (every entry from repo archestra) with Alice's task and
   * problem and Bob's task; a team proposal and a personal one made from it.
   */
  async function seedCountedInsight() {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.send(ctx.bob, [{ sessionId: "s2", problems: [] }]);
    const alices = await ctx.recordId(ctx.alice, "s1");
    const bobs = await ctx.recordId(ctx.bob, "s2");
    const runId = await ctx.makeRun();
    const insightId = await ctx.makeInsight({
      runId,
      entries: [
        { recordId: alices, entryId: "t0" },
        { recordId: alices, entryId: "p0" },
        { recordId: bobs, entryId: "t0" },
      ],
    });
    const lesson = (scope: "team" | "personal") =>
      ctx.makeLesson({ runId, scope, insightIds: [insightId] });
    const team = await ctx.makeProposal({
      runId,
      scope: "team",
      lessonIds: [await lesson("team")],
    });
    const personal = await ctx.makeProposal({
      runId,
      scope: "personal",
      lessonIds: [await lesson("personal")],
    });
    return { insightId, team, personal };
  }

  test("the list counts the tasks, problems, sessions and proposals each viewer may see", async () => {
    const { insightId } = await seedCountedInsight();
    const counts = async (user: { id: string }, query = "") => {
      const response = await get(user, `/api/dreamer/insights${query}`);
      expect(response.statusCode, response.body).toBe(200);
      const item = response
        .json()
        .find((insight: { id: string }) => insight.id === insightId);
      return {
        taskCount: item.taskCount,
        problemCount: item.problemCount,
        sessionsN: item.sessionsN,
        sessionsM: item.sessionsM,
        proposalCount: item.proposalCount,
      };
    };

    // The proposals' run went through 5 sessions (makeProposal).
    expect(await counts(ctx.alice)).toEqual({
      taskCount: 1,
      problemCount: 1,
      sessionsN: 1,
      sessionsM: 5,
      proposalCount: 2,
    });
    // Carol sees Alice's entries through the team insight, and only the team proposal.
    expect(await counts(ctx.carol)).toEqual({
      taskCount: 1,
      problemCount: 1,
      sessionsN: 1,
      sessionsM: 5,
      proposalCount: 1,
    });
    // Bob shares no team: only his own task; his entry is behind both proposals.
    expect(await counts(ctx.bob)).toEqual({
      taskCount: 1,
      problemCount: 0,
      sessionsN: 1,
      sessionsM: 5,
      proposalCount: 2,
    });
    expect(await counts(ctx.admin, "?all=true")).toEqual({
      taskCount: 2,
      problemCount: 1,
      sessionsN: 2,
      sessionsM: 5,
      proposalCount: 2,
    });
  });

  test("an insight whose run made no proposal has no session total", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.makeInsight({
      runId: await ctx.makeRun(),
      entries: [
        { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "t0" },
      ],
    });

    const [insight] = (await get(ctx.alice, "/api/dreamer/insights")).json();
    expect(insight).toMatchObject({
      taskCount: 1,
      problemCount: 0,
      sessionsN: 1,
      sessionsM: null,
      proposalCount: 0,
    });
  });

  test("an insight's page lists the proposals made from it that the viewer may see", async () => {
    const { insightId, team, personal } = await seedCountedInsight();
    const read = async (user: { id: string }) => {
      const response = await get(user, `/api/dreamer/insights/${insightId}`);
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    const proposalIds = (insight: { proposals: Array<{ id: string }> }) =>
      insight.proposals.map((proposal) => proposal.id).sort();

    const alices = await read(ctx.alice);
    expect(proposalIds(alices)).toEqual([team, personal].sort());
    expect(alices).toMatchObject({ sessionsN: 1, sessionsM: 5 });
    expect(alices.proposals[0]).toMatchObject({
      changeKind: "rule",
      target: "CLAUDE.md",
      body: { rule: "Check the runner image before rerunning CI." },
      label: null,
    });
    expect(proposalIds(await read(ctx.carol))).toEqual([team]);
    expect(proposalIds(await read(ctx.bob))).toEqual([team, personal].sort());
    // An admin opening the insight sees them all.
    expect(proposalIds(await read(ctx.admin))).toEqual([team, personal].sort());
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
