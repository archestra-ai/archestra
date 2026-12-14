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

  test("all=true lists everyone's proposals only for dreamer:admin", async () => {
    const { team, personal } = await seedAliceProposals();

    expect(ids(await get(ctx.bob, "/api/dreamer/proposals?all=true"))).toEqual(
      [],
    );
    expect(ids(await get(ctx.admin, "/api/dreamer/proposals"))).toEqual([]);
    expect(
      ids(await get(ctx.admin, "/api/dreamer/proposals?all=true")),
    ).toEqual([team, personal].sort());
  });

  test("a proposal reads with the whole chain: lessons, insights and entries", async () => {
    const { runId, insightId, team } = await seedAliceProposals();
    const record = await ctx.recordId(ctx.alice, "s1");

    const response = await get(ctx.carol, `/api/dreamer/proposals/${team}`);

    expect(response.statusCode, response.body).toBe(200);
    const proposal = response.json();
    expect(proposal).toMatchObject({
      id: team,
      runId,
      changeKind: "rule",
      scope: "team",
      target: "CLAUDE.md",
      body: { rule: "Check the runner image before rerunning CI." },
      sessionsN: 2,
      sessionsM: 5,
      label: null,
    });
    expect(proposal.lessons).toHaveLength(1);
    expect(proposal.lessons[0].insights).toHaveLength(1);
    const insight = proposal.lessons[0].insights[0];
    expect(insight).toMatchObject({
      id: insightId,
      scope: "team",
      repo: "archestra",
    });
    expect(insight.entries).toEqual([
      expect.objectContaining({
        recordId: record,
        entryId: "p0",
        kind: "problem",
        text: "Tests timed out on the first run",
        quote: "why is it so slow again",
        needed: "A note on the slow suite",
        steps: [],
      }),
      expect.objectContaining({
        recordId: record,
        entryId: "t0",
        kind: "task",
        text: "Fixed the flaky build",
        quote: null,
        steps: ["Read the failing log", "Pinned the runner image"],
        sessionId: "s1",
        day: "2026-12-01",
        repo: "archestra",
        userId: ctx.alice.id,
        userName: "Alice",
      }),
    ]);
  });

  test("compareRunId marks each proposal new, same or gone against that run", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    const record = await ctx.recordId(ctx.alice, "s1");
    const before = await ctx.makeRun();
    const after = await ctx.makeRun();
    const [a, b, c] = await Promise.all(
      ["t0", "p0", "t0"].map((entryId, index) =>
        ctx.makeInsight({
          runId: before,
          what: `insight ${index}`,
          entries: [{ recordId: record, entryId }],
        }),
      ),
    );
    const proposal = async (
      runId: string,
      changeKind: "rule" | "skill_edit" | "new_skill",
      insightId: string,
    ) =>
      ctx.makeProposal({
        runId,
        scope: "personal",
        changeKind,
        lessonIds: [
          await ctx.makeLesson({
            runId,
            scope: "personal",
            changeKind,
            insightIds: [insightId],
          }),
        ],
      });
    await proposal(before, "rule", a);
    const gone = await proposal(before, "skill_edit", b);
    const same = await proposal(after, "rule", a);
    const fresh = await proposal(after, "new_skill", c);

    const response = await get(
      ctx.alice,
      `/api/dreamer/proposals?runId=${after}&compareRunId=${before}`,
    );

    expect(response.statusCode, response.body).toBe(200);
    const marks = Object.fromEntries(
      response
        .json()
        .map((item: { id: string; comparison: string }) => [
          item.id,
          item.comparison,
        ]),
    );
    expect(marks).toEqual({ [same]: "same", [fresh]: "new", [gone]: "gone" });

    const withoutRun = await get(
      ctx.alice,
      `/api/dreamer/proposals?compareRunId=${before}`,
    );
    expect(withoutRun.statusCode).toBe(400);
  });
});
