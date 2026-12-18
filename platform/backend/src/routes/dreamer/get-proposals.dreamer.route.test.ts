import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import { DREAMER_TEST_REPO, useDreamerTestApp } from "@/test/dreamer-route-app";
import type { DreamerCitation } from "@/types/dreamer";

/** The fixture repo spelled another way: the same canonical repo. */
const SAME_REPO_HTTPS = "https://github.com/archestra-ai/archestra";
/** Both spellings above, as one repo. */
const CANONICAL_REPO = "github.com/archestra-ai/archestra";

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
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "b1" }]);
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

  test("every member sees every proposal, a single person's included, with its cases; a record stays its person's", async () => {
    const { team, personal } = await seedAliceProposals();
    const record = await ctx.recordId(ctx.alice, "s1");

    for (const user of [ctx.alice, ctx.bob, ctx.carol, ctx.member, ctx.admin]) {
      expect(ids(await get(user, "/api/dreamer/proposals"))).toEqual(
        [team, personal].sort(),
      );
    }
    const read = await get(ctx.member, `/api/dreamer/proposals/${personal}`);
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({
      scope: "personal",
      people: [{ userId: ctx.alice.id, name: "Alice" }],
    });
    expect(read.json().insights).toEqual([
      expect.objectContaining({ scope: "personal" }),
    ]);

    expect(
      (await get(ctx.member, `/api/dreamer/records/${record}`)).statusCode,
    ).toBe(404);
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

  test("a proposal reads nested: each insight, its lessons of this proposal, each lesson's cases", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "b1" }]);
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

    // Carol sees the insight of Alice's alone that comes with it too.
    expect(treeOf(await read(ctx.carol))).toEqual({
      [first]: [shared, onlyFirst].sort(),
      [second]: [shared],
    });

    const proposal = await read(ctx.alice);
    expect(proposal).toMatchObject({
      id: proposalId,
      runId,
      changeKind: "rule",
      scope: "team",
      target: "CLAUDE.md",
      body: { rule: "Check the runner image before rerunning CI." },
      supportPieces: 2,
      corpusPieces: 5,
      label: null,
    });
    expect(treeOf(proposal)).toEqual({
      [first]: [shared, onlyFirst].sort(),
      [second]: [shared],
    });

    const insight = proposal.insights.find(
      (item: { id: string }) => item.id === second,
    );
    // From one person: personal, though it comes with a team proposal.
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
        repo: CANONICAL_REPO,
        userId: ctx.alice.id,
        userName: "Alice",
      }),
    ]);
  });

  test("a proposal counts the people all its entries come from, through its lessons and their insights", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "s2" }]);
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
      people: [
        { userId: ctx.alice.id, name: "Alice" },
        { userId: ctx.bob.id, name: "Bob" },
      ],
    });
  });

  test("a shared proposal names everyone its entries come from, through its lessons and their insights, and its one repo, once", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "s2", repo: SAME_REPO_HTTPS }]);
    const runId = await ctx.makeRun();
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
      repos: [CANONICAL_REPO],
    });
  });

  test("a proposal names the people and repos its single-person insights bring, to anyone", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "s2", repo: SAME_REPO_HTTPS }]);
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
      insights: [expect.objectContaining({ id: bobsInsight })],
      people: [
        { userId: ctx.alice.id, name: "Alice" },
        { userId: ctx.bob.id, name: "Bob" },
      ],
      repos: [CANONICAL_REPO],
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

  test("a person's filter keeps the proposals that cite them; shared keeps the team's", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "s2" }]);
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
    ).toEqual([alone, together].sort());
    expect(
      ids(await get(ctx.carol, `/api/dreamer/proposals?owner=${ctx.bob.id}`)),
    ).toEqual([together]);
    expect(
      ids(await get(ctx.carol, "/api/dreamer/proposals?owner=mine")),
    ).toEqual([]);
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

  test("a proposal reads the scope it was stored with, whatever its citations", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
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

    const read = await get(ctx.carol, `/api/dreamer/proposals/${id}`);
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({
      scope: "team",
      peopleCount: 1,
      body: {
        text: "Pin the runner image.",
        to: { scope: "team", path: "CLAUDE.md" },
      },
    });
    expect(read.json().body).not.toHaveProperty("cases");
    expect(
      ids(await get(ctx.carol, "/api/dreamer/proposals?owner=shared")),
    ).toEqual([id]);
  });

  test("citations from a known repo and an unknown one leave a proposal no repo", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "b1", repo: "archestra" }]);
    const runId = await ctx.makeRun();
    const id = await ctx.makeProposal({
      runId,
      scope: "team",
      citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1", null)],
      lessonIds: [
        await ctx.makeLesson({ runId, scope: "team", insightIds: [] }),
      ],
    });

    expect((await get(ctx.carol, "/api/dreamer/proposals")).json()).toEqual([
      expect.objectContaining({ id, scope: "team", repo: null }),
    ]);
  });

  test("a withdrawn citation no longer counts toward a proposal's people", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "b1" }]);
    const runId = await ctx.makeRun();
    const id = await ctx.makeProposal({
      runId,
      scope: "team",
      citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
      lessonIds: [
        await ctx.makeLesson({ runId, scope: "team", insightIds: [] }),
      ],
    });
    expect(
      ids(await get(ctx.bob, "/api/dreamer/proposals?owner=mine")),
    ).toEqual([id]);

    // A tombstone alone (as an older worker leaves it) already takes it out.
    await db.insert(schema.dreamerTombstonesTable).values({
      organizationId: ctx.organizationId,
      userId: ctx.bob.id,
      pieceKey: "b1",
      reason: "deleted",
    });

    expect(
      ids(await get(ctx.bob, "/api/dreamer/proposals?owner=mine")),
    ).toEqual([]);
    expect((await get(ctx.carol, "/api/dreamer/proposals")).json()).toEqual([
      expect.objectContaining({ id, scope: "team", peopleCount: 1 }),
    ]);
  });

  test("a proposal citing nothing or a withdrawn piece is read with no people; one whose only cited record was deleted is gone", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "b1" }]);
    await ctx.publish(ctx.carol, [{ sessionId: "c1" }]);
    const alices = await ctx.recordId(ctx.alice, "s1");
    const bobs = await ctx.recordId(ctx.bob, "b1");
    const carols = await ctx.recordId(ctx.carol, "c1");
    const runId = await ctx.makeRun();
    const propose = async (
      target: string,
      citations: DreamerCitation[],
      recordId: string,
    ) =>
      ctx.makeProposal({
        runId,
        scope: "personal",
        target,
        citations,
        lessonIds: [
          await ctx.makeLesson({
            runId,
            scope: "personal",
            insightIds: [],
            entries: [{ recordId, entryId: "t0" }],
          }),
        ],
      });
    const none = await propose("NONE.md", [], alices);
    const live = await propose("LIVE.md", [cite(ctx.alice, "s1")], alices);
    const tombstoned = await propose(
      "TOMBSTONED.md",
      [cite(ctx.carol, "c1")],
      carols,
    );
    const deleted = await propose("DELETED.md", [cite(ctx.bob, "b1")], bobs);
    // A tombstone alone (as an older worker leaves it) keeps the snapshot.
    await db.insert(schema.dreamerTombstonesTable).values({
      organizationId: ctx.organizationId,
      userId: ctx.carol.id,
      pieceKey: "c1",
      reason: "deleted",
    });
    const removed = await ctx.app.inject({
      method: "DELETE",
      url: `/api/dreamer/records/${bobs}`,
      headers: ctx.as(ctx.bob),
    });
    expect(removed.statusCode, removed.body).toBe(200);

    const peopleCounts = (response: {
      json(): Array<{ id: string; peopleCount: number }>;
    }) =>
      Object.fromEntries(
        response.json().map((item) => [item.id, item.peopleCount]),
      );
    const expected = { [none]: 0, [live]: 1, [tombstoned]: 0 };
    expect(
      peopleCounts(await get(ctx.member, "/api/dreamer/proposals")),
    ).toEqual(expected);
    expect(
      peopleCounts(
        await get(ctx.member, `/api/dreamer/proposals?runId=${runId}`),
      ),
    ).toEqual(expected);
    for (const [user, owned] of [
      [ctx.alice, [live]],
      [ctx.bob, []],
      [ctx.carol, []],
    ] as const) {
      expect(ids(await get(user, "/api/dreamer/proposals?owner=mine"))).toEqual(
        owned,
      );
    }

    const detail = async (id: string) => {
      const response = await get(ctx.member, `/api/dreamer/proposals/${id}`);
      expect(response.statusCode, response.body).toBe(200);
      const { peopleCount, people } = response.json();
      return { peopleCount, people };
    };
    // The detail's people come from the entries it shows, not its citations.
    expect(await detail(none)).toEqual({
      peopleCount: 0,
      people: [{ userId: ctx.alice.id, name: "Alice" }],
    });
    expect(await detail(live)).toEqual({
      peopleCount: 1,
      people: [{ userId: ctx.alice.id, name: "Alice" }],
    });
    expect(await detail(tombstoned)).toEqual({
      peopleCount: 0,
      people: [{ userId: ctx.carol.id, name: "Carol" }],
    });
    const gone = await get(ctx.member, `/api/dreamer/proposals/${deleted}`);
    expect(gone.statusCode).toBe(404);
    expect(gone.json()).toMatchObject({
      error: { message: "Proposal not found" },
    });
  });

  test("a proposal shows each person's own entries where two people's sessions share an id", async () => {
    const sessionOf = (sessionId: string, did: string) => ({
      sessionId,
      tasks: [{ id: "t0", did, skill: null, steps: "" }],
      problems: [],
    });
    await ctx.publish(ctx.alice, [sessionOf("s1", "Alice pinned the runner")]);
    await ctx.publish(ctx.bob, [sessionOf("s1", "Bob retried the job")]);
    await ctx.publish(ctx.carol, [sessionOf("c1", "Carol cached the deps")]);
    const t0 = async (user: { id: string }, sessionId: string) => ({
      recordId: await ctx.recordId(user, sessionId),
      entryId: "t0",
    });
    const runId = await ctx.makeRun();
    const insightId = await ctx.makeInsight({
      runId,
      what: "CI is flaky",
      entries: [
        await t0(ctx.alice, "s1"),
        await t0(ctx.bob, "s1"),
        await t0(ctx.carol, "c1"),
      ],
    });
    // Bob's s1 is in the insight, but the proposal cites Alice's s1 and
    // Carol's c1 only.
    const id = await ctx.makeProposal({
      runId,
      scope: "team",
      citations: [cite(ctx.alice, "s1"), cite(ctx.carol, "c1")],
      lessonIds: [
        await ctx.makeLesson({
          runId,
          scope: "team",
          insightIds: [insightId],
          entries: [await t0(ctx.alice, "s1"), await t0(ctx.carol, "c1")],
        }),
      ],
    });

    const response = await get(ctx.member, `/api/dreamer/proposals/${id}`);
    expect(response.statusCode, response.body).toBe(200);
    const proposal = response.json();
    type Entry = {
      userId: string;
      userName: string;
      sessionId: string;
      text: string;
    };
    const sources = proposal.insights.flatMap(
      (insight: {
        id: string;
        what: string;
        lessons: Array<{ entries: Entry[] }>;
      }) =>
        insight.lessons.flatMap((lesson) =>
          lesson.entries.map((entry) => ({
            insightId: insight.id,
            what: insight.what,
            userId: entry.userId,
            userName: entry.userName,
            sessionId: entry.sessionId,
            text: entry.text,
          })),
        ),
    );
    expect(
      [...sources].sort((a, b) => a.userName.localeCompare(b.userName)),
    ).toEqual([
      {
        insightId,
        what: "CI is flaky",
        userId: ctx.alice.id,
        userName: "Alice",
        sessionId: "s1",
        text: "Alice pinned the runner",
      },
      {
        insightId,
        what: "CI is flaky",
        userId: ctx.carol.id,
        userName: "Carol",
        sessionId: "c1",
        text: "Carol cached the deps",
      },
    ]);
    expect(proposal.peopleCount).toBe(2);
    expect(proposal.repos).toEqual([DREAMER_TEST_REPO]);
    // People are read from the insight's entries too, uncited Bob's included.
    expect(proposal.people).toEqual([
      { userId: ctx.alice.id, name: "Alice" },
      { userId: ctx.bob.id, name: "Bob" },
      { userId: ctx.carol.id, name: "Carol" },
    ]);
  });
});
