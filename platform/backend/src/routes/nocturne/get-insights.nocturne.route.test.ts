import { describe, expect, test } from "@/test";
import { nocturneProposalBody } from "@/test/nocturne-proposal-body";
import { useNocturneTestApp } from "@/test/nocturne-route-app";

describe("GET /api/nocturne/insights", () => {
  const ctx = useNocturneTestApp();

  const get = (user: { id: string }, url: string) =>
    ctx.app.inject({ method: "GET", url, headers: ctx.as(user) });

  test("an insight from two people is the team's; from one, personal; everyone sees both", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "s2" }]);
    const s1 = await ctx.recordId(ctx.alice, "s1");
    const s2 = await ctx.recordId(ctx.bob, "s2");
    const runId = await ctx.makeRun();
    const team = await ctx.makeInsight({
      runId,
      entries: [
        { recordId: s1, entryId: "t0" },
        { recordId: s2, entryId: "t0" },
      ],
    });
    const personal = await ctx.makeInsight({
      runId,
      entries: [{ recordId: s1, entryId: "p0" }],
    });

    const mine = await get(ctx.alice, `/api/nocturne/insights?runId=${runId}`);
    expect(mine.statusCode, mine.body).toBe(200);
    expect(
      Object.fromEntries(
        mine
          .json()
          .map((item: { id: string; scope: string }) => [item.id, item.scope]),
      ),
    ).toEqual({ [team]: "team", [personal]: "personal" });

    const carols = await get(ctx.carol, "/api/nocturne/insights");
    expect(
      carols
        .json()
        .map((item: { id: string }) => item.id)
        .sort(),
    ).toEqual([team, personal].sort());
    const read = await get(ctx.carol, `/api/nocturne/insights/${personal}`);
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({
      scope: "personal",
      entries: [expect.objectContaining({ entryId: "p0", userName: "Alice" })],
    });
  });

  test("a shared insight shows another person's entries to everyone in the organization", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "s2" }]);
    const insightId = await ctx.makeInsight({
      runId: await ctx.makeRun(),
      entries: [
        { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "p0" },
        { recordId: await ctx.recordId(ctx.bob, "s2"), entryId: "t0" },
      ],
    });

    for (const user of [ctx.bob, ctx.member]) {
      const response = await get(user, `/api/nocturne/insights/${insightId}`);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "problem",
            quote: "why is it so slow again",
            userName: "Alice",
          }),
        ]),
      );
    }
  });

  /**
   * One shared insight (entries from two people) with Alice's task and
   * problem and Bob's task; a team proposal and a personal one made from it.
   */
  async function seedCountedInsight() {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "s2", problems: [] }]);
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
    const team = await ctx.makeProposal({
      runId,
      scope: "team",
      insightIds: [insightId],
    });
    const personal = await ctx.makeProposal({
      runId,
      scope: "personal",
      insightIds: [insightId],
    });
    return { insightId, team, personal };
  }

  test("the list counts the tasks, problems, sessions and proposals, and the people behind it", async () => {
    const { insightId } = await seedCountedInsight();
    const counts = async (user: { id: string }) => {
      const response = await get(user, "/api/nocturne/insights");
      expect(response.statusCode, response.body).toBe(200);
      const item = response
        .json()
        .find((insight: { id: string }) => insight.id === insightId);
      return {
        taskCount: item.taskCount,
        problemCount: item.problemCount,
        sessions: item.sessions,
        pieces: item.pieces,
        corpusPieces: item.corpusPieces,
        proposalCount: item.proposalCount,
        peopleCount: item.peopleCount,
      };
    };

    // The proposals' run went through 5 pieces (makeProposal). Its entries
    // come from Alice and Bob; Carol, who has none in it, counts the same.
    for (const user of [ctx.alice, ctx.carol]) {
      expect(await counts(user)).toEqual({
        taskCount: 2,
        problemCount: 1,
        sessions: 2,
        pieces: 2,
        corpusPieces: 5,
        proposalCount: 2,
        peopleCount: 2,
      });
    }
  });

  test("the pieces a session was cut into at its compactions are one session", async () => {
    // Alice's `s1` and its continuation `s1-c1`, and Bob's own `s1`.
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }, { sessionId: "s1-c1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "s1" }]);
    await ctx.makeInsight({
      runId: await ctx.makeRun(),
      entries: [
        { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "t0" },
        { recordId: await ctx.recordId(ctx.alice, "s1-c1"), entryId: "t0" },
        { recordId: await ctx.recordId(ctx.bob, "s1"), entryId: "t0" },
      ],
    });

    const [insight] = (await get(ctx.alice, "/api/nocturne/insights")).json();
    expect(insight).toMatchObject({ sessions: 2, pieces: 3 });
  });

  test("an insight's page shows its kind, description and the quotes of its own entries", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    const s1 = await ctx.recordId(ctx.alice, "s1");
    const insightId = await ctx.makeInsight({
      runId: await ctx.makeRun(),
      kind: "chore",
      description: "Releases are cut by hand every Friday",
      entries: [{ recordId: s1, entryId: "t0" }],
      // p0 is no entry of the insight: its quote is not shown.
      quotes: [
        { recordId: s1, entryId: "p0", text: "not this one" },
        { recordId: s1, entryId: "t0", text: "cut the release" },
      ],
    });

    const response = await get(ctx.bob, `/api/nocturne/insights/${insightId}`);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      kind: "chore",
      description: "Releases are cut by hand every Friday",
      quotes: [{ recordId: s1, entryId: "t0", text: "cut the release" }],
    });
    const [listed] = (await get(ctx.bob, "/api/nocturne/insights")).json();
    expect(listed).toMatchObject({ kind: "chore" });
    expect(listed).not.toHaveProperty("quotes");
  });

  test("an insight whose run made no proposal has no session total", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.makeInsight({
      runId: await ctx.makeRun(),
      entries: [
        { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "t0" },
      ],
    });

    const [insight] = (await get(ctx.alice, "/api/nocturne/insights")).json();
    expect(insight).toMatchObject({
      taskCount: 1,
      problemCount: 0,
      sessions: 1,
      pieces: 1,
      corpusPieces: null,
      proposalCount: 0,
      peopleCount: 1,
    });
  });

  test("an insight's page lists the proposals made from it", async () => {
    const { insightId, team, personal } = await seedCountedInsight();
    const read = async (user: { id: string }) => {
      const response = await get(user, `/api/nocturne/insights/${insightId}`);
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    const proposalIds = (insight: { proposals: Array<{ id: string }> }) =>
      insight.proposals.map((proposal) => proposal.id).sort();

    const alices = await read(ctx.alice);
    expect(proposalIds(alices)).toEqual([team, personal].sort());
    expect(alices).toMatchObject({ sessions: 2, pieces: 2, corpusPieces: 5 });
    expect(alices.proposals[0]).toMatchObject({
      changeKind: "rule",
      target: "CLAUDE.md",
      body: nocturneProposalBody(),
      label: null,
    });
    expect(proposalIds(await read(ctx.carol))).toEqual([team, personal].sort());
  });

  test("an insight's page and the list say why the last run that curated it proposed no change", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    const entries = [
      { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "t0" },
    ];
    const runId = await ctx.makeRun();
    const unchanged = await ctx.makeInsight({
      runId,
      entries,
      noChange: { reason: "A recurring task", category: "no_matching_sink" },
    });
    const undecided = await ctx.makeInsight({ runId, entries });
    const read = async (insightId: string) => {
      const response = await get(
        ctx.carol,
        `/api/nocturne/insights/${insightId}`,
      );
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };

    expect((await read(unchanged)).noChange).toEqual({
      reason: "A recurring task",
      category: "no_matching_sink",
    });
    expect((await read(undecided)).noChange).toBeNull();
    expect((await read(unchanged)).skipReason).toBe("no_matching_sink");

    // The list carries the category, for its filter by outcome.
    const list = await get(ctx.carol, `/api/nocturne/insights?runId=${runId}`);
    expect(list.statusCode, list.body).toBe(200);
    const skipReasons = Object.fromEntries(
      list
        .json()
        .map((insight: { id: string; skipReason: string | null }) => [
          insight.id,
          insight.skipReason,
        ]),
    );
    expect(skipReasons).toEqual({
      [unchanged]: "no_matching_sink",
      [undecided]: null,
    });
  });

  test("a run lists the insights it touched", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    const record = await ctx.recordId(ctx.alice, "s1");
    const first = await ctx.makeRun();
    const second = await ctx.makeRun();
    const insightId = await ctx.makeInsight({
      runId: first,
      entries: [{ recordId: record, entryId: "t0" }],
    });

    expect(
      (await get(ctx.alice, `/api/nocturne/insights?runId=${first}`)).json(),
    ).toHaveLength(1);
    expect(
      (await get(ctx.alice, `/api/nocturne/insights?runId=${second}`)).json(),
    ).toEqual([]);
    expect((await get(ctx.alice, "/api/nocturne/insights")).json()[0].id).toBe(
      insightId,
    );
  });

  test("mine keeps the caller's own insights, shared the team's, a person's filter those with an entry of theirs", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "s2" }]);
    const s1 = await ctx.recordId(ctx.alice, "s1");
    const s2 = await ctx.recordId(ctx.bob, "s2");
    const runId = await ctx.makeRun();
    const alone = await ctx.makeInsight({
      runId,
      entries: [{ recordId: s1, entryId: "t0" }],
    });
    const together = await ctx.makeInsight({
      runId,
      entries: [
        { recordId: s1, entryId: "p0" },
        { recordId: s2, entryId: "t0" },
      ],
    });
    const idsFor = async (user: { id: string }, owner: string) =>
      (await get(user, `/api/nocturne/insights?owner=${owner}`))
        .json()
        .map((item: { id: string }) => item.id)
        .sort();

    expect(await idsFor(ctx.alice, "mine")).toEqual([alone]);
    expect(await idsFor(ctx.bob, "mine")).toEqual([]);
    expect(await idsFor(ctx.carol, ctx.bob.id)).toEqual([together]);
    expect(await idsFor(ctx.carol, "mine")).toEqual([]);
    expect(await idsFor(ctx.carol, "shared")).toEqual([together]);
  });
});
