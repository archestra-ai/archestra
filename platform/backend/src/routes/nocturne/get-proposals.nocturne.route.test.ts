import type { NocturneProposalBody } from "@archestra/shared/nocturne";
import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import { nocturneProposalBody } from "@/test/nocturne-proposal-body";
import { useNocturneTestApp } from "@/test/nocturne-route-app";
import { recordQueries } from "@/test/query-counter";
import type { NocturneCitation } from "@/types/nocturne";

/** The fixture repo spelled another way: the same canonical repo. */
const SAME_REPO_HTTPS = "https://github.com/archestra-ai/archestra";
/** Both spellings above, as one repo. */
const CANONICAL_REPO = "github.com/archestra-ai/archestra";

type EntryRef = { recordId: string; entryId: string };
type Person = { id: string; name: string };
type ListedProposal = { id: string; peopleCount: number };

describe("GET /api/nocturne/proposals", () => {
  const ctx = useNocturneTestApp();

  const get = (user: { id: string }, url: string) =>
    ctx.app.inject({ method: "GET", url, headers: ctx.as(user) });
  const list = async (user: { id: string }, query = "") =>
    (await get(user, `/api/nocturne/proposals${query}`)).json() as Array<
      ListedProposal & Record<string, unknown>
    >;
  const ids = (items: Array<{ id: string }>) =>
    items.map((item) => item.id).sort();
  const read = async (user: { id: string }, id: string) => {
    const response = await get(user, `/api/nocturne/proposals/${id}`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const person = (user: Person) => ({ userId: user.id, name: user.name });
  /** The user's entry of the session. */
  const entry = async (
    user: { id: string },
    sessionId: string,
    entryId = "t0",
  ) => ({ recordId: await ctx.recordId(user, sessionId), entryId }) as EntryRef;
  /** A proposal made from one insight per group of entries. */
  const propose = async (
    runId: string,
    scope: "team" | "personal",
    groups: EntryRef[][],
    fields: { citations?: NocturneCitation[]; target?: string } = {},
  ) => {
    const insightIds: string[] = [];
    for (const entries of groups) {
      insightIds.push(await ctx.makeInsight({ runId, entries }));
    }
    return ctx.makeProposal({ runId, scope, insightIds, ...fields });
  };
  /** Each insight of a proposal's detail, by id, with the refs of its entries. */
  const insightsOf = (proposal: {
    insights: Array<{ id: string; entries: EntryRef[] }>;
  }) =>
    Object.fromEntries(
      proposal.insights.map((insight) => [
        insight.id,
        insight.entries.map(({ recordId, entryId }) => ({ recordId, entryId })),
      ]),
    );
  /** A citation of the person's piece, as a snapshot holds it. */
  const cite = (
    user: { id: string },
    pieceKey: string,
    canonicalRepo: string | null = CANONICAL_REPO,
  ): NocturneCitation => ({
    pieceKey,
    userId: user.id,
    canonicalRepo,
    day: "2026-12-01",
  });
  /** A tombstone alone, as an older worker leaves it. */
  const tombstone = (user: { id: string }, pieceKey: string) =>
    db.insert(schema.nocturneTombstonesTable).values({
      organizationId: ctx.organizationId,
      userId: user.id,
      pieceKey,
      reason: "deleted",
    });

  test("every member sees every proposal, a single person's included, with its cases; runId lists that run's", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "b1" }]);
    const t0 = await entry(ctx.alice, "s1");
    const p0 = await entry(ctx.alice, "s1", "p0");
    const runId = await ctx.makeRun();
    const insightId = await ctx.makeInsight({ runId, entries: [t0, p0] });
    const team = await propose(runId, "team", [
      [t0, await entry(ctx.bob, "b1")],
    ]);
    const personal = await ctx.makeProposal({
      runId,
      scope: "personal",
      changeKind: "skill_edit",
      insightIds: [insightId],
    });

    for (const user of [ctx.alice, ctx.bob, ctx.carol, ctx.member, ctx.admin]) {
      expect(ids(await list(user))).toEqual([team, personal].sort());
    }
    const detail = await read(ctx.member, personal);
    expect(detail).toMatchObject({
      scope: "personal",
      people: [person(ctx.alice)],
    });
    expect(insightsOf(detail)).toEqual({ [insightId]: [p0, t0] });

    const later = await ctx.makeRun();
    const laterProposal = await ctx.makeProposal({
      runId: later,
      scope: "personal",
      insightIds: [insightId],
    });
    expect(ids(await list(ctx.alice, `?runId=${runId}`))).toEqual(
      [team, personal].sort(),
    );
    expect(ids(await list(ctx.alice, `?runId=${later}`))).toEqual([
      laterProposal,
    ]);
  });

  test("a proposal reads the insights it was made from, each with its cited entries", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "b1" }]);
    const t0 = await entry(ctx.alice, "s1");
    const p0 = await entry(ctx.alice, "s1", "p0");
    const bobs = await entry(ctx.bob, "b1");
    const runId = await ctx.makeRun();
    const first = await ctx.makeInsight({
      runId,
      what: "first",
      entries: [t0, bobs],
    });
    const second = await ctx.makeInsight({
      runId,
      what: "second",
      entries: [p0],
    });
    // Another proposal of the same insight brings none of its own here.
    await ctx.makeProposal({ runId, scope: "team", insightIds: [first] });
    const proposalId = await ctx.makeProposal({
      runId,
      scope: "team",
      insightIds: [first, second],
    });
    const tree = {
      [first]: [t0, bobs].sort((a, b) => a.recordId.localeCompare(b.recordId)),
      [second]: [p0],
    };

    // Carol sees the entries of Alice's and Bob's sessions too.
    expect(insightsOf(await read(ctx.carol, proposalId))).toEqual(tree);
    const proposal = await read(ctx.alice, proposalId);
    expect(proposal).toMatchObject({
      id: proposalId,
      runId,
      changeKind: "rule",
      scope: "team",
      target: "CLAUDE.md",
      body: nocturneProposalBody(),
      supportPieces: 2,
      corpusPieces: 5,
      label: null,
    });
    expect(insightsOf(proposal)).toEqual(tree);
    const entriesOf = (id: string) =>
      proposal.insights.find((item: { id: string }) => item.id === id).entries;
    expect(entriesOf(second)).toEqual([
      expect.objectContaining({
        ...p0,
        kind: "problem",
        text: "Tests timed out on the first run",
        quote: "why is it so slow again",
        needed: "A note on the slow suite",
        steps: null,
      }),
    ]);
    expect(
      entriesOf(first).find((item: EntryRef) => item.recordId === t0.recordId),
    ).toMatchObject({
      ...t0,
      kind: "task",
      text: "Fixed the flaky build",
      quote: null,
      steps: "Read the failing log, pinned the runner image. No trouble.",
      sessionId: "s1",
      day: "2026-12-01",
      repo: CANONICAL_REPO,
      userId: ctx.alice.id,
      userName: "Alice",
    });
  });

  test.each([
    ["one insight of both", (a: EntryRef, b: EntryRef) => [[b, a]]],
    ["an insight each", (a: EntryRef, b: EntryRef) => [[b], [a]]],
  ])(
    "a proposal counts and names everyone its cited entries come from, and its one repo, once: %s",
    async (_, groupsOf) => {
      await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
      await ctx.publish(ctx.bob, [{ sessionId: "s2", repo: SAME_REPO_HTTPS }]);
      const alices = await entry(ctx.alice, "s1", "p0");
      const runId = await ctx.makeRun();
      const fromBoth = await propose(
        runId,
        "team",
        groupsOf(alices, await entry(ctx.bob, "s2")),
      );
      const fromAlice = await propose(runId, "personal", [[alices]]);

      expect(
        Object.fromEntries(
          (await list(ctx.carol)).map((item) => [item.id, item.peopleCount]),
        ),
      ).toEqual({ [fromBoth]: 2, [fromAlice]: 1 });
      expect(await read(ctx.carol, fromBoth)).toMatchObject({
        peopleCount: 2,
        people: [person(ctx.alice), person(ctx.bob)],
        repos: [CANONICAL_REPO],
      });
    },
  );

  test("mine keeps the caller's own proposals, shared the team's, a person's filter only their own", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "s2" }]);
    const runId = await ctx.makeRun();
    const alone = await propose(runId, "personal", [
      [await entry(ctx.alice, "s1")],
    ]);
    const together = await propose(runId, "team", [
      [await entry(ctx.bob, "s2"), await entry(ctx.alice, "s1", "p0")],
    ]);

    for (const [user, query, expected] of [
      [ctx.alice, "mine", [alone]],
      [ctx.bob, "mine", []],
      [ctx.carol, ctx.alice.id, [alone]],
      [ctx.carol, ctx.bob.id, []],
      [ctx.carol, "mine", []],
      [ctx.alice, "shared", [together]],
    ] as const) {
      expect(ids(await list(user, `?owner=${query}`))).toEqual(expected);
    }
  });

  test("a proposal reads the scope it was stored with, whatever its citations", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    const runId = await ctx.makeRun();
    const id = await propose(runId, "team", [[await entry(ctx.alice, "s1")]], {
      citations: [cite(ctx.alice, "s1")],
    });
    expect(await read(ctx.carol, id)).toMatchObject({
      scope: "team",
      peopleCount: 1,
    });
    expect(ids(await list(ctx.carol, "?owner=shared"))).toEqual([id]);
  });

  test("a proposal stored before budgets were in tokens reads no budget and no fit, never its lines as tokens", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    const runId = await ctx.makeRun();
    const id = await propose(runId, "team", [[await entry(ctx.alice, "s1")]]);
    const { budget_tokens: _, fit: __, ...current } = nocturneProposalBody();
    const lineFit = {
      changed_lines: 1,
      positive_net: 1,
      net_lines: 1,
      allowed_growth: 20,
      base_lines: 10,
      context_cap: 150,
    };
    const stored = {
      ...current,
      weight: 0,
      budget: 20,
      fit: lineFit,
      additional_files: [
        {
          path: "scripts/release.sh",
          destination:
            "repo:github.com/archestra-ai/archestra:scripts/release.sh",
          edits: [{ old: "make deploy\n", new: "make deploy || exit 1\n" }],
          fit: { ...lineFit, context_cap: null },
        },
      ],
    };
    const expected = {
      ...current,
      weight: 0,
      budget_tokens: null,
      fit: null,
      additional_files: [{ ...stored.additional_files[0], fit: null }],
    };
    const { budget: ___, ...unbudgeted } = stored;
    // What an older version wrote, and what a run it curated published after
    // the upgrade: line counts and no budget of either kind.
    for (const body of [stored, unbudgeted]) {
      await db
        .update(schema.nocturneProposalsTable)
        // The column's type is today's body.
        .set({ body: body as unknown as NocturneProposalBody })
        .where(eq(schema.nocturneProposalsTable.id, id));

      expect((await read(ctx.carol, id)).body).toEqual(expected);
      const [listed] = await list(ctx.carol);
      expect(listed.body).toEqual(expected);
    }
  });

  test("citations from a known repo and an unknown one leave a proposal no repo", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "b1", repo: "archestra" }]);
    const id = await propose(await ctx.makeRun(), "team", [], {
      citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1", null)],
    });
    expect(await list(ctx.carol)).toEqual([
      expect.objectContaining({ id, scope: "team", repo: null }),
    ]);
  });

  test("a withdrawn citation no longer counts toward a proposal's people", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "b1" }]);
    const id = await propose(await ctx.makeRun(), "team", [], {
      citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
    });
    expect(await list(ctx.carol)).toEqual([
      expect.objectContaining({ id, scope: "team", peopleCount: 2 }),
    ]);

    await tombstone(ctx.bob, "b1");

    expect(await list(ctx.carol)).toEqual([
      expect.objectContaining({ id, scope: "team", peopleCount: 1 }),
    ]);
  });

  test("a proposal citing nothing or a withdrawn piece shows no entry and no people; one whose only cited record was deleted is gone", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "b1" }]);
    await ctx.publish(ctx.carol, [{ sessionId: "c1" }]);
    const alices = await entry(ctx.alice, "s1");
    const runId = await ctx.makeRun();
    const personal = (
      target: string,
      cited: NocturneCitation[],
      of: EntryRef,
    ) => propose(runId, "personal", [[of]], { target, citations: cited });
    const none = await personal("NONE.md", [], alices);
    const live = await personal("LIVE.md", [cite(ctx.alice, "s1")], alices);
    const tombstoned = await personal(
      "TOMBSTONED.md",
      [cite(ctx.carol, "c1")],
      await entry(ctx.carol, "c1"),
    );
    const bobs = await entry(ctx.bob, "b1");
    const deleted = await personal("DELETED.md", [cite(ctx.bob, "b1")], bobs);
    // The tombstone keeps the snapshot.
    await tombstone(ctx.carol, "c1");
    const removed = await ctx.app.inject({
      method: "DELETE",
      url: `/api/nocturne/records/${bobs.recordId}`,
      headers: ctx.as(ctx.bob),
    });
    expect(removed.statusCode, removed.body).toBe(200);

    for (const query of ["", `?runId=${runId}`]) {
      expect(
        Object.fromEntries(
          (await list(ctx.member, query)).map((item) => [
            item.id,
            item.peopleCount,
          ]),
        ),
      ).toEqual({ [none]: 0, [live]: 1, [tombstoned]: 0 });
    }
    for (const [user, owned] of [
      [ctx.alice, [live]],
      [ctx.bob, []],
      [ctx.carol, []],
    ] as const) {
      expect(ids(await list(user, "?owner=mine"))).toEqual(owned);
    }
    // Each insight keeps its entry; only a live citation shows it.
    for (const [id, people, entries] of [
      [none, [], []],
      [live, [person(ctx.alice)], [alices]],
      [tombstoned, [], []],
    ] as const) {
      const detail = await read(ctx.member, id);
      expect({
        peopleCount: detail.peopleCount,
        people: detail.people,
        entries: Object.values(insightsOf(detail)).flat(),
      }).toEqual({ peopleCount: people.length, people, entries });
    }
    expect(
      (await get(ctx.member, `/api/nocturne/proposals/${deleted}`)).statusCode,
    ).toBe(404);
  });

  test("a proposal shows each person's own entries where two people's sessions share an id", async () => {
    for (const [user, sessionId, did] of [
      [ctx.alice, "s1", "Alice pinned the runner"],
      [ctx.bob, "s1", "Bob retried the job"],
      [ctx.carol, "c1", "Carol cached the deps"],
    ] as const) {
      await ctx.publish(user, [
        {
          sessionId,
          tasks: [{ id: "t0", did, skill: null, steps: "" }],
          problems: [],
        },
      ]);
    }
    const runId = await ctx.makeRun();
    const insightId = await ctx.makeInsight({
      runId,
      what: "CI is flaky",
      entries: [
        await entry(ctx.alice, "s1"),
        await entry(ctx.bob, "s1"),
        await entry(ctx.carol, "c1"),
      ],
    });
    // Bob's s1 is in the insight, but the proposal cites Alice's s1 and
    // Carol's c1 only.
    const proposal = await read(
      ctx.member,
      await ctx.makeProposal({
        runId,
        scope: "team",
        citations: [cite(ctx.alice, "s1"), cite(ctx.carol, "c1")],
        insightIds: [insightId],
      }),
    );
    type Entry = { userId: string; userName: string; sessionId: string };
    const sources = proposal.insights.flatMap(
      (insight: { id: string; title: string; entries: Entry[] }) =>
        insight.entries.map((item) => ({
          insightId: insight.id,
          insightTitle: insight.title,
          ...item,
        })),
    );
    expect(
      [...sources].sort((a, b) => a.userName.localeCompare(b.userName)),
    ).toEqual(
      (
        [
          [ctx.alice, "s1", "Alice pinned the runner"],
          [ctx.carol, "c1", "Carol cached the deps"],
        ] as const
      ).map(([user, sessionId, text]) =>
        expect.objectContaining({
          insightId,
          insightTitle: "CI is flaky",
          userId: user.id,
          userName: user.name,
          sessionId,
          text,
        }),
      ),
    );
    // Uncited Bob is in the insight, but not behind this proposal.
    expect(proposal).toMatchObject({
      peopleCount: 2,
      repos: [CANONICAL_REPO],
      people: [person(ctx.alice), person(ctx.carol)],
    });
  });

  test("an entry its session no longer has leaves the proposal, which keeps citing the session", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.bob, [{ sessionId: "b1" }]);
    const bobs = await entry(ctx.bob, "b1");
    const runId = await ctx.makeRun();
    const insightId = await ctx.makeInsight({
      runId,
      entries: [await entry(ctx.alice, "s1"), bobs],
    });
    const id = await ctx.makeProposal({
      runId,
      scope: "team",
      insightIds: [insightId],
    });

    await ctx.publish(ctx.alice, [
      {
        sessionId: "s1",
        tasks: [{ id: "t0", did: "Rewrote the deploy script", steps: "" }],
      },
    ]);

    const detail = await read(ctx.member, id);
    expect(detail).toMatchObject({
      peopleCount: 2,
      people: [person(ctx.bob)],
    });
    expect(insightsOf(detail)).toEqual({ [insightId]: [bobs] });
  });

  test("a change on a person's computer reads as theirs to them alone", async () => {
    const runId = await ctx.makeRun();
    const personal = await propose(runId, "personal", [], {
      target: "~/.claude/CLAUDE.md",
      citations: [cite(ctx.alice, "s1")],
    });

    for (const [user, fromViewer] of [
      [ctx.alice, true],
      [ctx.bob, false],
    ] as const) {
      expect(await read(user, personal)).toMatchObject({
        sink: "archestra_cli",
        fromViewer,
      });
      expect(await list(user, `?runId=${runId}`)).toEqual([
        expect.objectContaining({ id: personal, fromViewer }),
      ]);
    }
    const applied = await ctx.app.inject({
      method: "POST",
      url: `/api/nocturne/proposals/${personal}/apply`,
      headers: ctx.as(ctx.bob),
    });
    expect(applied.statusCode).toBe(400);
  });

  test("a run whose proposals none can apply is read without the organization's history", async () => {
    const runId = await ctx.makeRun();
    const bad = await propose(runId, "team", [], { citations: [] });
    const labeled = await ctx.app.inject({
      method: "PUT",
      url: "/api/nocturne/labels",
      headers: ctx.as(ctx.alice),
      payload: {
        targetType: "proposal",
        targetId: bad,
        label: "bad",
        feedback: "Too generic.",
      },
    });
    expect(labeled.statusCode, labeled.body).toBe(200);
    const rowsRead = async () => {
      const { result, rowCounts } = await recordQueries(() =>
        list(ctx.alice, `?runId=${runId}`),
      );
      expect(ids(result)).toEqual([bad]);
      return rowCounts.reduce((total, rows) => total + rows, 0);
    };
    // A first read may fill caches the next ones skip.
    await rowsRead();
    const before = await rowsRead();

    const other = await ctx.makeRun();
    for (const intentKey of ["a", "b", "c"]) {
      await ctx.makeProposal({
        runId: other,
        scope: "team",
        insightIds: [],
        intentKey,
      });
    }

    expect(await rowsRead()).toBe(before);
  });
});
