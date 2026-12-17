import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import { DREAMER_TEST_REPO, useDreamerTestApp } from "@/test/dreamer-route-app";
import type { DreamerCitation } from "@/types/dreamer";

/** The fixture repo spelled another way: the same canonical repo. */
const SAME_REPO_HTTPS = "https://github.com/archestra-ai/archestra";

describe("GET /api/dreamer/proposals", () => {
  const ctx = useDreamerTestApp();

  const get = (user: { id: string }, url: string) =>
    ctx.app.inject({ method: "GET", url, headers: ctx.as(user) });
  const ids = (response: { json(): Array<{ id: string }> }) =>
    response
      .json()
      .map((item) => item.id)
      .sort();

  /**
   * A personal proposal from Alice's session alone, and a team proposal from
   * hers and Bob's, in one repo.
   */
  async function seedAliceProposals() {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.send(ctx.bob, [{ sessionId: "b1" }]);
    const record = await ctx.recordId(ctx.alice, "s1");
    const runId = await ctx.makeRun();
    const insightId = await ctx.makeInsight({
      runId,
      entries: [
        { recordId: record, entryId: "t0" },
        { recordId: record, entryId: "p0" },
      ],
    });
    const sharedInsight = await ctx.makeInsight({
      runId,
      entries: [
        { recordId: record, entryId: "t0" },
        { recordId: await ctx.recordId(ctx.bob, "b1"), entryId: "t0" },
      ],
    });
    const team = await ctx.makeProposal({
      runId,
      scope: "team",
      lessonIds: [
        await ctx.makeLesson({
          runId,
          scope: "team",
          insightIds: [sharedInsight],
        }),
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

  test("everyone sees a team proposal; a personal one only its person", async () => {
    const { team, personal } = await seedAliceProposals();

    expect(ids(await get(ctx.alice, "/api/dreamer/proposals"))).toEqual(
      [team, personal].sort(),
    );
    for (const user of [ctx.bob, ctx.carol, ctx.member]) {
      expect(ids(await get(user, "/api/dreamer/proposals"))).toEqual([team]);
    }

    const personalForCarol = await get(
      ctx.carol,
      `/api/dreamer/proposals/${personal}`,
    );
    expect(personalForCarol.statusCode).toBe(404);
  });

  test("another member sees a shared proposal with every case, but not a personal one or the record, and cannot delete it", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.send(ctx.bob, [{ sessionId: "b1" }]);
    const record = await ctx.recordId(ctx.alice, "s1");
    const cases = [
      { recordId: record, entryId: "t0" },
      { recordId: record, entryId: "p0" },
    ];
    const runId = await ctx.makeRun();
    const proposal = async (
      scope: "team" | "personal",
      insightEntries: typeof cases,
    ) =>
      ctx.makeProposal({
        runId,
        scope,
        lessonIds: [
          await ctx.makeLesson({
            runId,
            scope,
            insightIds: [
              await ctx.makeInsight({ runId, entries: insightEntries }),
            ],
            entries: cases,
          }),
        ],
      });
    // Bob's session makes the first one the team's.
    const team = await proposal("team", [
      ...cases,
      { recordId: await ctx.recordId(ctx.bob, "b1"), entryId: "t0" },
    ]);
    const personal = await proposal("personal", cases);
    const asMember = (url: string) => get(ctx.member, url);

    const shared = await asMember(`/api/dreamer/proposals/${team}`);
    expect(shared.statusCode, shared.body).toBe(200);
    const [lesson] = shared.json().insights[0].lessons;
    expect(lesson.entries).toEqual([
      expect.objectContaining({ entryId: "p0", userName: "Alice" }),
      expect.objectContaining({ entryId: "t0", userName: "Alice" }),
    ]);
    expect(
      (await asMember(`/api/dreamer/proposals/${personal}`)).statusCode,
    ).toBe(404);
    expect((await asMember(`/api/dreamer/records/${record}`)).statusCode).toBe(
      404,
    );
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: `/api/dreamer/records/${record}`,
      headers: ctx.as(ctx.member),
    });
    expect(deleted.statusCode).toBe(404);
    expect(
      (await get(ctx.alice, `/api/dreamer/records/${record}`)).statusCode,
    ).toBe(200);
  });

  test("an admin sees what anyone sees: their own items and the shared ones", async () => {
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
    await ctx.send(ctx.bob, [{ sessionId: "b1" }]);
    const record = await ctx.recordId(ctx.alice, "s1");
    const t0 = { recordId: record, entryId: "t0" };
    const p0 = { recordId: record, entryId: "p0" };
    const runId = await ctx.makeRun();
    // Bob's case in the first insight makes the proposals the team's.
    const first = await ctx.makeInsight({
      runId,
      what: "first",
      entries: [
        t0,
        { recordId: await ctx.recordId(ctx.bob, "b1"), entryId: "t0" },
      ],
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

    const read = async (user: { id: string }) => {
      const response = await get(user, `/api/dreamer/proposals/${proposalId}`);
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    const treeOf = (proposal: {
      insights: Array<{ id: string; lessons: Array<{ id: string }> }>;
    }) =>
      Object.fromEntries(
        proposal.insights.map((insight) => [
          insight.id,
          insight.lessons.map((lesson) => lesson.id).sort(),
        ]),
      );

    // Carol sees the team's insight, but not the one of Alice's alone that
    // comes with it.
    expect(treeOf(await read(ctx.carol))).toEqual({
      [first]: [shared, onlyFirst].sort(),
    });

    const proposal = await read(ctx.alice);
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
    expect(treeOf(proposal)).toEqual({
      [first]: [shared, onlyFirst].sort(),
      [second]: [shared],
    });

    const insight = proposal.insights.find(
      (item: { id: string }) => item.id === second,
    );
    // From one person: personal, though it comes with a team proposal; its
    // person sees it.
    expect(insight).toMatchObject({
      what: "second",
      scope: "personal",
      repo: DREAMER_TEST_REPO,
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
        repo: DREAMER_TEST_REPO,
        userId: ctx.alice.id,
        userName: "Alice",
      }),
    ]);
  });

  test("a proposal counts the people all its entries come from, through its lessons and their insights", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.send(ctx.bob, [{ sessionId: "s2" }]);
    const alices = await ctx.recordId(ctx.alice, "s1");
    const bobs = await ctx.recordId(ctx.bob, "s2");
    const runId = await ctx.makeRun();
    const bobsInsight = await ctx.makeInsight({
      runId,
      entries: [{ recordId: bobs, entryId: "t0" }],
    });
    const alicesInsight = await ctx.makeInsight({
      runId,
      entries: [{ recordId: alices, entryId: "t0" }],
    });
    // Alice's case is the lesson's own; Bob's comes through its insight.
    const fromBoth = await ctx.makeProposal({
      runId,
      scope: "personal",
      lessonIds: [
        await ctx.makeLesson({
          runId,
          scope: "personal",
          insightIds: [bobsInsight],
          entries: [{ recordId: alices, entryId: "p0" }],
        }),
      ],
    });
    const fromAlice = await ctx.makeProposal({
      runId,
      scope: "personal",
      lessonIds: [
        await ctx.makeLesson({
          runId,
          scope: "personal",
          insightIds: [alicesInsight],
        }),
      ],
    });

    // Alice may not see Bob's case, but he counts.
    const response = await get(ctx.alice, "/api/dreamer/proposals");
    expect(response.statusCode, response.body).toBe(200);
    expect(
      Object.fromEntries(
        response
          .json()
          .map((item: { id: string; peopleCount: number }) => [
            item.id,
            item.peopleCount,
          ]),
      ),
    ).toEqual({ [fromBoth]: 2, [fromAlice]: 1 });
    expect(
      (await get(ctx.alice, `/api/dreamer/proposals/${fromBoth}`)).json(),
    ).toMatchObject({
      peopleCount: 2,
      people: [{ userId: ctx.alice.id, name: "Alice" }],
    });
  });

  test("a shared proposal names everyone its entries come from, through its lessons and their insights, and each spelling of its one repo", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.send(ctx.bob, [{ sessionId: "s2", repo: SAME_REPO_HTTPS }]);
    const runId = await ctx.makeRun();
    // A shared insight: one of a single person's would not show to Carol.
    const sharedInsight = await ctx.makeInsight({
      runId,
      entries: [
        { recordId: await ctx.recordId(ctx.bob, "s2"), entryId: "t0" },
        { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "t0" },
      ],
    });
    const team = await ctx.makeProposal({
      runId,
      scope: "team",
      lessonIds: [
        await ctx.makeLesson({
          runId,
          scope: "team",
          insightIds: [sharedInsight],
          entries: [
            { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "p0" },
          ],
        }),
      ],
    });

    const response = await get(ctx.carol, `/api/dreamer/proposals/${team}`);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      people: [
        { userId: ctx.alice.id, name: "Alice" },
        { userId: ctx.bob.id, name: "Bob" },
      ],
      repos: [DREAMER_TEST_REPO, SAME_REPO_HTTPS].sort(),
    });
  });

  test("a shared proposal names no one, and no repo, only an insight of one person's brings, to anyone else", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.send(ctx.bob, [{ sessionId: "s2", repo: SAME_REPO_HTTPS }]);
    const runId = await ctx.makeRun();
    const bobsInsight = await ctx.makeInsight({
      runId,
      entries: [{ recordId: await ctx.recordId(ctx.bob, "s2"), entryId: "t0" }],
    });
    const team = await ctx.makeProposal({
      runId,
      scope: "team",
      lessonIds: [
        await ctx.makeLesson({
          runId,
          scope: "team",
          insightIds: [bobsInsight],
          entries: [
            { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "p0" },
          ],
        }),
      ],
    });

    const response = await get(ctx.carol, `/api/dreamer/proposals/${team}`);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      insights: [],
      people: [{ userId: ctx.alice.id, name: "Alice" }],
      repos: [DREAMER_TEST_REPO],
    });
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

  test("a person's filter keeps the proposals that come from them alone", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.send(ctx.bob, [{ sessionId: "s2" }]);
    const alices = await ctx.recordId(ctx.alice, "s1");
    const bobs = await ctx.recordId(ctx.bob, "s2");
    const runId = await ctx.makeRun();
    const alone = await ctx.makeProposal({
      runId,
      scope: "personal",
      lessonIds: [
        await ctx.makeLesson({
          runId,
          scope: "personal",
          insightIds: [
            await ctx.makeInsight({
              runId,
              entries: [{ recordId: alices, entryId: "t0" }],
            }),
          ],
        }),
      ],
    });
    // Alice's case is the lesson's own; Bob's comes through its insight.
    const together = await ctx.makeProposal({
      runId,
      scope: "team",
      lessonIds: [
        await ctx.makeLesson({
          runId,
          scope: "team",
          insightIds: [
            await ctx.makeInsight({
              runId,
              entries: [{ recordId: bobs, entryId: "t0" }],
            }),
          ],
          entries: [{ recordId: alices, entryId: "p0" }],
        }),
      ],
    });

    expect(
      ids(await get(ctx.alice, "/api/dreamer/proposals?owner=mine")),
    ).toEqual([alone]);
    expect(
      ids(await get(ctx.alice, `/api/dreamer/proposals?owner=${ctx.alice.id}`)),
    ).toEqual([alone]);
    expect(
      ids(await get(ctx.alice, "/api/dreamer/proposals?owner=shared")),
    ).toEqual([together]);
  });

  /** A citation of the person's piece, as a snapshot holds it. */
  const cite = (
    user: { id: string },
    pieceKey: string,
    canonicalRepo: string | null = "github.com/archestra-ai/archestra",
  ): DreamerCitation => ({
    pieceKey,
    userId: user.id,
    canonicalRepo,
    day: "2026-12-01",
    contentHash: null,
  });

  test("a proposal stored for the team that rests on one person is that person's alone", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    const record = await ctx.recordId(ctx.alice, "s1");
    const runId = await ctx.makeRun();
    const id = await ctx.makeProposal({
      runId,
      scope: "team",
      citations: [cite(ctx.alice, "s1")],
      lessonIds: [
        await ctx.makeLesson({
          runId,
          scope: "team",
          insightIds: [
            await ctx.makeInsight({
              runId,
              entries: [{ recordId: record, entryId: "t0" }],
            }),
          ],
        }),
      ],
    });
    await db
      .update(schema.dreamerProposalsTable)
      .set({
        body: {
          text: "Pin the runner image.",
          to: { scope: "team", path: "CLAUDE.md" },
          cases: ["s1:t0"],
        },
      })
      .where(eq(schema.dreamerProposalsTable.id, id));

    for (const user of [ctx.bob, ctx.carol, ctx.member]) {
      expect(ids(await get(user, "/api/dreamer/proposals"))).toEqual([]);
      expect((await get(user, `/api/dreamer/proposals/${id}`)).statusCode).toBe(
        404,
      );
    }
    const own = await get(ctx.alice, `/api/dreamer/proposals/${id}`);
    expect(own.statusCode, own.body).toBe(200);
    expect(own.json()).toMatchObject({
      scope: "personal",
      body: {
        text: "Pin the runner image.",
        to: { scope: "personal", path: "CLAUDE.md" },
      },
    });
    expect(own.json().body).not.toHaveProperty("cases");
    expect(
      ids(await get(ctx.alice, "/api/dreamer/proposals?owner=shared")),
    ).toEqual([]);
    expect(
      ids(await get(ctx.alice, "/api/dreamer/proposals?owner=mine")),
    ).toEqual([id]);
  });

  test("a person whose case reaches a proposal only through a mixed insight, and whom it does not cite, does not see it", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.send(ctx.bob, [{ sessionId: "b1" }]);
    const runId = await ctx.makeRun();
    const mixed = await ctx.makeInsight({
      runId,
      entries: [
        { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "t0" },
        { recordId: await ctx.recordId(ctx.bob, "b1"), entryId: "t0" },
      ],
    });
    const id = await ctx.makeProposal({
      runId,
      scope: "personal",
      citations: [cite(ctx.bob, "b1")],
      lessonIds: [
        await ctx.makeLesson({ runId, scope: "personal", insightIds: [mixed] }),
      ],
    });

    expect(ids(await get(ctx.alice, "/api/dreamer/proposals"))).toEqual([]);
    expect(
      (await get(ctx.alice, `/api/dreamer/proposals/${id}`)).statusCode,
    ).toBe(404);
    expect(ids(await get(ctx.bob, "/api/dreamer/proposals"))).toEqual([id]);
  });

  test("citations from a known repo and an unknown one make a personal proposal, seen by each person it cites", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.send(ctx.bob, [{ sessionId: "b1", repo: "archestra" }]);
    const runId = await ctx.makeRun();
    const id = await ctx.makeProposal({
      runId,
      scope: "team",
      citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1", null)],
      lessonIds: [
        await ctx.makeLesson({
          runId,
          scope: "team",
          insightIds: [
            await ctx.makeInsight({
              runId,
              entries: [
                {
                  recordId: await ctx.recordId(ctx.alice, "s1"),
                  entryId: "t0",
                },
                { recordId: await ctx.recordId(ctx.bob, "b1"), entryId: "t0" },
              ],
            }),
          ],
        }),
      ],
    });

    for (const user of [ctx.alice, ctx.bob]) {
      const response = await get(user, "/api/dreamer/proposals");
      expect(response.json()).toEqual([
        expect.objectContaining({ id, scope: "personal", repo: null }),
      ]);
    }
    expect(ids(await get(ctx.carol, "/api/dreamer/proposals"))).toEqual([]);
  });

  test("a retracted citation no longer counts: the proposal it made the team's is personal again", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.send(ctx.bob, [{ sessionId: "b1" }]);
    const runId = await ctx.makeRun();
    const id = await ctx.makeProposal({
      runId,
      scope: "team",
      citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
      lessonIds: [
        await ctx.makeLesson({ runId, scope: "team", insightIds: [] }),
      ],
    });
    expect(ids(await get(ctx.carol, "/api/dreamer/proposals"))).toEqual([id]);

    // A tombstone alone (as an older worker leaves it) already takes it out.
    await db.insert(schema.dreamerTombstonesTable).values({
      organizationId: ctx.organizationId,
      userId: ctx.bob.id,
      pieceKey: "b1",
      reason: "deleted",
    });

    expect(ids(await get(ctx.carol, "/api/dreamer/proposals"))).toEqual([]);
    expect(ids(await get(ctx.bob, "/api/dreamer/proposals"))).toEqual([]);
    expect((await get(ctx.alice, "/api/dreamer/proposals")).json()).toEqual([
      expect.objectContaining({ id, scope: "personal" }),
    ]);
  });
});
