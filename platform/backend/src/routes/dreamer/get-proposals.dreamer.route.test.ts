import { describe, expect, test } from "@/test";
import { useDreamerTestApp } from "@/test/dreamer-route-app";

describe("GET /api/dreamer/proposals", () => {
  const ctx = useDreamerTestApp();

  const get = (user: { id: string }, url: string) =>
    ctx.app.inject({ method: "GET", url, headers: ctx.as(user) });
  const ids = (response: { json(): Array<{ id: string }> }) =>
    response
      .json()
      .map((item) => item.id)
      .sort();

  /** Alice's sessions behind one team proposal and one personal proposal. */
  async function seedAliceProposals() {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    const record = await ctx.recordId(ctx.alice, "s1");
    const runId = await ctx.makeRun();
    const insightId = await ctx.makeInsight({
      runId,
      entries: [
        { recordId: record, entryId: "t0" },
        { recordId: record, entryId: "p0" },
      ],
    });
    const team = await ctx.makeProposal({
      runId,
      scope: "team",
      lessonIds: [
        await ctx.makeLesson({ runId, scope: "team", insightIds: [insightId] }),
      ],
    });
    const personal = await ctx.makeProposal({
      runId,
      scope: "personal",
      changeKind: "skill_edit",
      lessonIds: [
        await ctx.makeLesson({
          runId,
          scope: "personal",
          changeKind: "skill_edit",
          insightIds: [insightId],
        }),
      ],
    });
    return { runId, insightId, team, personal };
  }

  test("a teammate sees a team proposal but not a personal one", async () => {
    const { team, personal } = await seedAliceProposals();

    expect(ids(await get(ctx.alice, "/api/dreamer/proposals"))).toEqual(
      [team, personal].sort(),
    );
    expect(ids(await get(ctx.carol, "/api/dreamer/proposals"))).toEqual([team]);
    expect(ids(await get(ctx.bob, "/api/dreamer/proposals"))).toEqual([]);

    const personalForCarol = await get(
      ctx.carol,
      `/api/dreamer/proposals/${personal}`,
    );
    expect(personalForCarol.statusCode).toBe(404);
  });

  test("an admin sees only their own and their teams' items", async ({
    makeTeam,
    makeTeamMember,
  }) => {
    const { runId, team, personal } = await seedAliceProposals();
    await ctx.send(ctx.admin, [{ sessionId: "a1" }]);
    const adminRecord = await ctx.recordId(ctx.admin, "a1");
    const own = await ctx.makeProposal({
      runId,
      scope: "personal",
      lessonIds: [
        await ctx.makeLesson({
          runId,
          scope: "personal",
          insightIds: [
            await ctx.makeInsight({
              runId,
              entries: [{ recordId: adminRecord, entryId: "t0" }],
            }),
          ],
        }),
      ],
    });
    const shared = await makeTeam(ctx.organizationId, ctx.admin.id);
    await makeTeamMember(shared.id, ctx.admin.id);
    await makeTeamMember(shared.id, ctx.alice.id);

    // A leftover all=true from an older page widens nothing.
    for (const query of ["", "?all=true"]) {
      expect(
        ids(await get(ctx.admin, `/api/dreamer/proposals${query}`)),
      ).toEqual([own, team].sort());
    }
    const read = (id: string) => get(ctx.admin, `/api/dreamer/proposals/${id}`);
    expect((await read(team)).statusCode).toBe(200);
    expect((await read(personal)).statusCode).toBe(404);
    const aliceRecord = await ctx.recordId(ctx.alice, "s1");
    expect(
      (await get(ctx.admin, `/api/dreamer/records/${aliceRecord}`)).statusCode,
    ).toBe(404);
  });

  test("a proposal reads nested: each insight, its lessons of this proposal, each lesson's cases", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    const record = await ctx.recordId(ctx.alice, "s1");
    const t0 = { recordId: record, entryId: "t0" };
    const p0 = { recordId: record, entryId: "p0" };
    const runId = await ctx.makeRun();
    const first = await ctx.makeInsight({
      runId,
      what: "first",
      entries: [t0],
    });
    const second = await ctx.makeInsight({
      runId,
      what: "second",
      entries: [p0],
    });
    const shared = await ctx.makeLesson({
      runId,
      scope: "team",
      insightIds: [first, second],
      entries: [t0, p0],
    });
    const onlyFirst = await ctx.makeLesson({
      runId,
      scope: "team",
      insightIds: [first],
      entries: [t0],
    });
    // A lesson of the same insight in another proposal is not this one's.
    await ctx.makeProposal({
      runId,
      scope: "team",
      lessonIds: [
        await ctx.makeLesson({ runId, scope: "team", insightIds: [first] }),
      ],
    });
    const proposalId = await ctx.makeProposal({
      runId,
      scope: "team",
      lessonIds: [shared, onlyFirst],
    });

    const response = await get(
      ctx.carol,
      `/api/dreamer/proposals/${proposalId}`,
    );

    expect(response.statusCode, response.body).toBe(200);
    const proposal = response.json();
    expect(proposal).toMatchObject({
      id: proposalId,
      runId,
      changeKind: "rule",
      scope: "team",
      target: "CLAUDE.md",
      body: { rule: "Check the runner image before rerunning CI." },
      sessionsN: 2,
      sessionsM: 5,
      label: null,
    });
    const tree = Object.fromEntries(
      proposal.insights.map(
        (insight: { id: string; lessons: Array<{ id: string }> }) => [
          insight.id,
          insight.lessons.map((lesson) => lesson.id).sort(),
        ],
      ),
    );
    expect(tree).toEqual({
      [first]: [shared, onlyFirst].sort(),
      [second]: [shared],
    });

    const insight = proposal.insights.find(
      (item: { id: string }) => item.id === second,
    );
    expect(insight).toMatchObject({
      what: "second",
      scope: "team",
      repo: "archestra",
      label: null,
    });
    const [lesson] = insight.lessons;
    expect(lesson).not.toHaveProperty("label");
    expect(lesson.entries).toEqual([
      expect.objectContaining({
        recordId: record,
        entryId: "p0",
        kind: "problem",
        text: "Tests timed out on the first run",
        quote: "why is it so slow again",
        needed: "A note on the slow suite",
        steps: null,
      }),
      expect.objectContaining({
        recordId: record,
        entryId: "t0",
        kind: "task",
        text: "Fixed the flaky build",
        quote: null,
        steps: "Read the failing log, pinned the runner image. No trouble.",
        sessionId: "s1",
        day: "2026-12-01",
        repo: "archestra",
        userId: ctx.alice.id,
        userName: "Alice",
      }),
    ]);
  });

  test("runId lists the proposals of that run", async () => {
    const { runId, insightId, team, personal } = await seedAliceProposals();
    const later = await ctx.makeRun();
    const laterProposal = await ctx.makeProposal({
      runId: later,
      scope: "personal",
      lessonIds: [
        await ctx.makeLesson({
          runId: later,
          scope: "personal",
          insightIds: [insightId],
        }),
      ],
    });

    expect(
      ids(await get(ctx.alice, `/api/dreamer/proposals?runId=${runId}`)),
    ).toEqual([team, personal].sort());
    expect(
      ids(await get(ctx.alice, `/api/dreamer/proposals?runId=${later}`)),
    ).toEqual([laterProposal]);
  });
});
