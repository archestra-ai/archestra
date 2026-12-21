import type {
  NocturneChangeKind,
  NocturneHandoff,
  NocturneProposalBody,
  NocturneRunStatus,
  NocturneScope,
} from "@archestra/shared/nocturne";
import { and, eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { nocturnePieceId } from "@/models/nocturne-evidence";
import {
  nocturneFeedback,
  nocturneIntentPrompt,
  sameIntent,
} from "@/models/nocturne-feedback";
import { nocturneTransaction } from "@/models/nocturne-write";
import { describe, expect, test } from "@/test";
import { nocturneProposalBody } from "@/test/nocturne-proposal-body";
import { useNocturneTestApp } from "@/test/nocturne-route-app";
import type {
  NocturneCitation,
  NocturnePieceRef,
  NocturnePromptHash,
} from "@/types/nocturne";

const REPO = "github.com/archestra-ai/archestra";
const OTHER_REPO = "github.com/acme/other";

/**
 * A handoff's body as a run stored it before budgets were in tokens and
 * briefs had a done condition: neither field is in it.
 */
function legacyHandoffBody(
  brief: Omit<NocturneHandoff, "done_condition">,
): NocturneProposalBody {
  const { budget_tokens: _, ...body } = nocturneProposalBody({
    edits: [],
    fit: null,
  });
  return { ...body, handoff: brief } as NocturneProposalBody;
}

describe("proposals up for review, and what their labels feed back", () => {
  const ctx = useNocturneTestApp();

  const get = (user: { id: string }, url: string) =>
    ctx.app.inject({ method: "GET", url, headers: ctx.as(user) });
  const ids = async (user: { id: string }, url = "/api/nocturne/proposals") => {
    const response = await get(user, url);
    expect(response.statusCode, response.body).toBe(200);
    return response
      .json()
      .map((item: { id: string }) => item.id)
      .sort();
  };
  const label = (
    user: { id: string },
    targetType: "insight" | "proposal",
    targetId: string,
    value: "good" | "bad",
    feedback = "",
  ) =>
    ctx.app.inject({
      method: "PUT",
      url: "/api/nocturne/labels",
      headers: ctx.as(user),
      payload: { targetType, targetId, label: value, feedback },
    });
  const cite = (
    user: { id: string },
    pieceKey: string,
    canonicalRepo: string | null = REPO,
  ): NocturneCitation => ({
    pieceKey,
    userId: user.id,
    canonicalRepo,
    day: "2026-12-01",
  });
  const hashes = (...prompts: string[]) => prompts as NocturnePromptHash[];

  /** People's pieces, in one order whatever the database's. */
  const pieces = (...refs: Array<[{ id: string }, string]>) =>
    sortPieces(refs.map(([user, pieceKey]) => ({ userId: user.id, pieceKey })));

  /** Alice's sessions s1..s3 and Bob's b1..b2, all in the fixture repo. */
  async function sendSessions() {
    await ctx.publish(
      ctx.alice,
      ["s1", "s2", "s3"].map((sessionId) => ({ sessionId })),
    );
    await ctx.publish(
      ctx.bob,
      ["b1", "b2"].map((sessionId) => ({ sessionId })),
    );
  }

  async function run(status: NocturneRunStatus = "done") {
    return ctx.makeRun(status);
  }

  async function propose(params: {
    runId: string;
    citations: NocturneCitation[];
    scope?: NocturneScope;
    changeKind?: NocturneChangeKind;
    target?: string;
    intentKey?: string;
    fingerprint?: string;
    body?: NocturneProposalBody;
    supportPieces?: number;
  }) {
    const scope = params.scope ?? "team";
    return ctx.makeProposal({
      ...params,
      scope,
      insightIds: [],
    });
  }

  describe("GET /api/nocturne/proposals without a run", () => {
    test("a skill re-proposed under another name by the next run is listed once, as the newer one", async () => {
      await sendSessions();
      const first = await run();
      const older = await propose({
        runId: first,
        changeKind: "new_skill",
        target: "archestra-local-preview-stack",
        intentKey:
          "team|github.com/archestra-ai/archestra|new_skill|archestra-local-preview-stack",
        citations: [
          cite(ctx.alice, "s1"),
          cite(ctx.alice, "s2"),
          cite(ctx.bob, "b1"),
        ],
      });
      const second = await run();
      const newer = await propose({
        runId: second,
        changeKind: "new_skill",
        target: "archestra-preview-devstack",
        intentKey:
          "team|github.com/archestra-ai/archestra|new_skill|archestra-preview-devstack",
        citations: [
          cite(ctx.alice, "s1"),
          cite(ctx.alice, "s2"),
          cite(ctx.bob, "b1"),
          cite(ctx.bob, "b2"),
        ],
      });

      expect(await ids(ctx.carol)).toEqual([newer]);
      expect(
        await ids(ctx.carol, `/api/nocturne/proposals?runId=${first}`),
      ).toEqual([older]);
    });

    test("two edits that cite different sessions are both kept, the older one carried forward while unlabeled", async () => {
      await sendSessions();
      const first = await run();
      const older = await propose({
        runId: first,
        changeKind: "skill_edit",
        target: ".claude/skills/merge-queue/SKILL.md",
        citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
      });
      const second = await run();
      const newer = await propose({
        runId: second,
        changeKind: "skill_edit",
        target: ".claude/skills/preview/SKILL.md",
        citations: [cite(ctx.alice, "s2"), cite(ctx.bob, "b2")],
      });

      expect(await ids(ctx.carol)).toEqual([older, newer].sort());

      // Once labeled, an earlier run's proposal is no longer up for review.
      expect(
        (await label(ctx.carol, "proposal", older, "good")).statusCode,
      ).toBe(200);
      expect(await ids(ctx.carol)).toEqual([newer]);
    });

    test("edits out of other prompts of the same long sessions are both kept; the same prompts proposed again, however worded, are one", async () => {
      await sendSessions();
      const cited = (alice: string[], bob: string[]) => [
        { ...cite(ctx.alice, "s1"), intentPrompts: hashes(...alice) },
        { ...cite(ctx.bob, "b1"), intentPrompts: hashes(...bob) },
      ];
      const edit = async (target: string, citations: NocturneCitation[]) =>
        propose({
          runId: await run(),
          changeKind: "skill_edit",
          target: `.claude/skills/${target}/SKILL.md`,
          citations,
        });
      const deploy = await edit("deploy", cited(["a0", "a1"], ["b0"]));
      const review = await edit("review", cited(["a7", "a8"], ["b5"]));
      // The same two pieces, but disjoint prompts: two intents.
      expect(await ids(ctx.carol)).toEqual([deploy, review].sort());

      const reworded = await edit("code-review", cited(["a7", "a8"], ["b5"]));
      expect(await ids(ctx.carol)).toEqual([deploy, reworded].sort());

      // One that does not know its prompts is compared by its pieces.
      const unknown = await edit("ci", [
        cite(ctx.alice, "s1"),
        cite(ctx.bob, "b1"),
      ]);
      expect(await ids(ctx.carol)).toEqual([unknown]);
    });

    test("the last finished run counts: a newer failed or unfinished run hides nothing", async () => {
      await sendSessions();
      const done = await run();
      const pending = await propose({
        runId: done,
        citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
      });
      const failed = await run("failed");
      // What a newer run would supersede it with, had it finished.
      await propose({
        runId: failed,
        citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
      });
      await run("running");

      expect(await ids(ctx.carol)).toEqual([pending]);
    });

    test("the last finished run's proposals are listed even when labeled; before any run finishes, none", async () => {
      await sendSessions();
      const first = await run("failed");
      await propose({
        runId: first,
        citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
      });
      expect(await ids(ctx.carol)).toEqual([]);

      const second = await run();
      const latest = await propose({
        runId: second,
        citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
      });
      expect(
        (await label(ctx.carol, "proposal", latest, "bad", "Too generic"))
          .statusCode,
      ).toBe(200);
      expect(await ids(ctx.carol)).toEqual([latest]);
    });

    test("another person's newer personal proposal of the same intent does not hide yours", async () => {
      await sendSessions();
      const first = await run();
      const intentKey = "personal||rule|CLAUDE.md";
      const hers = await propose({
        runId: first,
        scope: "personal",
        intentKey,
        citations: [cite(ctx.alice, "s1")],
      });
      const second = await run();
      const his = await propose({
        runId: second,
        scope: "personal",
        intentKey,
        citations: [cite(ctx.bob, "b1")],
      });

      // Each still stands, for everyone.
      for (const user of [ctx.alice, ctx.carol]) {
        expect(await ids(user)).toEqual([hers, his].sort());
      }
    });

    test("the owner filter narrows what is up for review", async () => {
      await sendSessions();
      const first = await run();
      await propose({
        runId: first,
        citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
      });
      const second = await run();
      const newer = await propose({
        runId: second,
        citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
      });
      const mine = await propose({
        runId: second,
        scope: "personal",
        citations: [cite(ctx.alice, "s3")],
      });

      expect(await ids(ctx.alice, "/api/nocturne/proposals?owner=mine")).toEqual(
        [mine],
      );
      expect(
        await ids(ctx.alice, "/api/nocturne/proposals?owner=shared"),
      ).toEqual([newer]);
    });

    test("a stored personal handoff stays its owner's alone, its brief without a done condition; a team handoff is everyone's", async () => {
      await sendSessions();
      const runId = await run();
      const personal = await propose({
        runId,
        scope: "personal",
        changeKind: "handoff",
        target: "personal",
        citations: [cite(ctx.alice, "s1"), cite(ctx.alice, "s2")],
        intentKey: "topic:reviews",
        fingerprint: "brief:reviews",
        body: legacyHandoffBody({
          title: "Reviews block merges",
          owner: "human",
          problem: "PRs wait two days for a review.",
          recommended_action: "Add a second reviewer.",
        }),
      });
      const team = await propose({
        runId,
        changeKind: "handoff",
        target: REPO,
        citations: [cite(ctx.alice, "s3"), cite(ctx.bob, "b1")],
        intentKey: "issue:flaky-e2e",
        fingerprint: "brief:flaky-e2e",
        body: nocturneProposalBody({
          to: { scope: "team", path: null, destination: `repo:${REPO}` },
          edits: [],
          fit: null,
          handoff: {
            title: "Flaky e2e",
            owner: "coding_agent",
            problem: "The e2e job fails one run in three.",
            recommended_action: "Quarantine and fix the test.",
            done_condition: "The e2e job passes ten runs in a row.",
          },
        }),
      });

      expect(await ids(ctx.alice)).toEqual([personal, team].sort());
      const mine = await get(ctx.alice, `/api/nocturne/proposals/${personal}`);
      expect(mine.statusCode, mine.body).toBe(200);
      expect(mine.json().body).toMatchObject({
        budget_tokens: null,
        handoff: {
          title: "Reviews block merges",
          owner: "human",
          problem: "PRs wait two days for a review.",
          recommended_action: "Add a second reviewer.",
          done_condition: null,
        },
      });
      const shared = await get(ctx.bob, `/api/nocturne/proposals/${team}`);
      expect(shared.json().body.handoff.done_condition).toBe(
        "The e2e job passes ten runs in a row.",
      );
      for (const user of [ctx.bob, ctx.carol]) {
        expect(await ids(user)).toEqual([team]);
        const detail = await get(user, `/api/nocturne/proposals/${personal}`);
        expect(detail.statusCode).toBe(404);
        const labeled = await label(user, "proposal", personal, "good");
        expect(labeled.statusCode).toBe(404);
      }

      // Its owner's comment keeps it from coming back, but no curator reads it.
      for (const id of [personal, team]) {
        const labeled = await label(ctx.alice, "proposal", id, "bad", "No");
        expect(labeled.statusCode).toBe(200);
      }
      const feedback = await nocturneFeedback.forCuratorScope({
        organizationId: ctx.organizationId,
        canonicalRepo: REPO,
      });
      expect(feedback.rejected.map((r) => r.targetId)).toEqual([team]);
      expect(
        feedback.dismissed
          .map((d) => [d.targetId, d.intentKey, d.fingerprint])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      ).toEqual(
        [
          [personal, "topic:reviews", "brief:reviews"],
          [team, "issue:flaky-e2e", "brief:flaky-e2e"],
        ].sort((a, b) => a[0].localeCompare(b[0])),
      );
    });

    test("a personal handoff citing two people's sessions is shown to neither", async () => {
      await sendSessions();
      const runId = await run();
      const mixed = await propose({
        runId,
        scope: "personal",
        changeKind: "handoff",
        target: "personal",
        citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
        intentKey: "topic:sentry-cli",
        fingerprint: "brief:sentry-cli",
        body: legacyHandoffBody({
          title: "sentry-cli fails its signature check",
          owner: "human",
          problem: "The installed binary is rejected by macOS.",
          recommended_action: "Reinstall sentry-cli from the official script.",
        }),
      });

      for (const user of [ctx.alice, ctx.bob, ctx.carol]) {
        expect(await ids(user)).toEqual([]);
        const detail = await get(user, `/api/nocturne/proposals/${mixed}`);
        expect(detail.statusCode).toBe(404);
      }
    });

    test("a newer handoff hides an older one of its issue only, never a sibling of another problem", async () => {
      await sendSessions();
      const citations = [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")];
      const handoff = (
        owner: "human" | "coding_agent",
        problem: string,
        recommended_action = "Quarantine and fix the test.",
      ) => ({
        changeKind: "handoff" as const,
        target: REPO,
        citations,
        // The issue key: the repository, the owner and the problem.
        intentKey: `issue:${owner}:${problem}`,
        fingerprint: `brief:${owner}:${problem}:${recommended_action}`,
        body: nocturneProposalBody({
          edits: [],
          fit: null,
          handoff: {
            title: problem,
            owner,
            problem,
            recommended_action,
            done_condition: "It stops.",
          },
        }),
      });
      const first = await run();
      await propose({
        runId: first,
        ...handoff("coding_agent", "The e2e job fails one run in three."),
      });
      const forPerson = await propose({
        runId: first,
        ...handoff("human", "The e2e job fails one run in three."),
      });
      const sibling = await propose({
        runId: first,
        ...handoff("coding_agent", "The lint job runs out of memory."),
      });
      const second = await run();
      const newerForAgent = await propose({
        runId: second,
        ...handoff(
          "coding_agent",
          "The e2e job fails one run in three.",
          "Retry the login step.",
        ),
      });

      expect(await ids(ctx.carol)).toEqual(
        [forPerson, sibling, newerForAgent].sort(),
      );
    });

    test("a stored handoff without an issue is still hidden by a newer handoff on its sessions", async () => {
      await sendSessions();
      const citations = [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")];
      const first = await run();
      await propose({
        runId: first,
        changeKind: "handoff",
        target: REPO,
        citations,
        intentKey: "topic:e2e-and-lint",
        fingerprint: "brief:e2e-and-lint",
        body: legacyHandoffBody({
          title: "CI is flaky",
          owner: "coding_agent",
          problem: "The e2e job and the lint job fail at random.",
          recommended_action: "Fix both jobs.",
        }),
      });
      const second = await run();
      const focused = await propose({
        runId: second,
        changeKind: "handoff",
        target: REPO,
        citations,
        intentKey: "issue:e2e",
        fingerprint: "brief:e2e",
        body: nocturneProposalBody({
          edits: [],
          fit: null,
          handoff: {
            title: "Flaky e2e",
            owner: "coding_agent",
            problem: "The e2e job fails one run in three.",
            recommended_action: "Quarantine and fix the test.",
            done_condition: "The e2e job passes ten runs in a row.",
          },
        }),
      });

      expect(await ids(ctx.carol)).toEqual([focused]);
    });
  });

  describe("the order proposals are listed in", () => {
    /** The ids in the order the list returns them: what the page steps through too. */
    const order = async (user: { id: string }, url: string) => {
      const response = await get(user, url);
      expect(response.statusCode, response.body).toBe(200);
      return response.json().map((item: { id: string }) => item.id);
    };

    test("the heaviest first, then the one more pieces support, then by id; with a run or without, after filtering", async () => {
      await sendSessions();
      const first = await run();
      const superseded = await propose({
        runId: first,
        citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
        body: nocturneProposalBody({ weight: 0.99 }),
      });
      const carried = await propose({
        runId: first,
        changeKind: "skill_edit",
        target: ".claude/skills/preview/SKILL.md",
        citations: [cite(ctx.alice, "s2")],
        body: nocturneProposalBody({ weight: 0.3 }),
      });
      const second = await run();
      const newer = await propose({
        runId: second,
        citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
        body: nocturneProposalBody({ weight: 0.5 }),
      });
      const mine = await propose({
        runId: second,
        scope: "personal",
        citations: [cite(ctx.alice, "s3")],
        body: nocturneProposalBody({ weight: 0.5 }),
        supportPieces: 4,
      });
      const legacy = await propose({
        runId: second,
        changeKind: "handoff",
        target: REPO,
        citations: [cite(ctx.bob, "b2")],
        body: {
          ...legacyHandoffBody({
            title: "Flaky preview stack",
            owner: "coding_agent",
            problem: "The preview stack fails to start.",
            recommended_action: "Pin the chart version.",
          }),
          weight: 0.7,
        },
      });
      const weightless = [
        await propose({
          runId: second,
          changeKind: "skill_edit",
          target: ".claude/skills/a/SKILL.md",
          citations: [cite(ctx.bob, "b2")],
          body: nocturneProposalBody({ weight: 0 }),
        }),
        await propose({
          runId: second,
          changeKind: "skill_edit",
          target: ".claude/skills/b/SKILL.md",
          citations: [cite(ctx.bob, "b2")],
          body: nocturneProposalBody({ weight: 0 }),
        }),
      ].sort();

      expect(await order(ctx.alice, "/api/nocturne/proposals")).toEqual([
        legacy,
        mine,
        newer,
        carried,
        ...weightless,
      ]);
      expect(
        await order(ctx.alice, "/api/nocturne/proposals?owner=shared"),
      ).toEqual([legacy, newer, carried, ...weightless]);
      expect(
        await order(ctx.alice, `/api/nocturne/proposals?runId=${second}`),
      ).toEqual([legacy, mine, newer, ...weightless]);
      // A run's own list keeps what a newer run supersedes, in the same order.
      expect(
        await order(ctx.alice, `/api/nocturne/proposals?runId=${first}`),
      ).toEqual([superseded, carried]);
    });

    test("by the review score where there is one, a score of 0 included, else by the weight", async () => {
      await sendSessions();
      const runId = await run();
      const scored = (reviewScore: number) => ({
        provider: "jev" as const,
        model: "jev-1.16.0",
        spec_version: "nocturne-score/1",
        review_score: reviewScore,
        actionable_quality: 0.5,
        distribution: [0, 0.25, 0.5, 0.25, 0],
        flags: {
          generic_platitude: 0,
          umbrella_or_bundled: 0,
          short_lived_or_trivial: 0,
          rewrites_unrelated_user_text: 0,
        },
        cost: { latencyMs: 5, inputTokens: 10, outputTokens: 0, costUsd: null },
      });
      const skill = (name: string, body: NocturneProposalBody) =>
        propose({
          runId,
          changeKind: "skill_edit",
          target: `.claude/skills/${name}/SKILL.md`,
          citations: [cite(ctx.bob, "b2")],
          body,
        });
      // The same proposals the frontend's sorter is pinned on, in the same order.
      const scoredZero = await skill(
        "zero",
        nocturneProposalBody({ weight: 5, decision_score: scored(0) }),
      );
      const unscored = await skill(
        "plain",
        nocturneProposalBody({ weight: 0.5 }),
      );
      const scoredHigh = await skill(
        "high",
        nocturneProposalBody({ weight: 0.1, decision_score: scored(2) }),
      );

      const response = await get(ctx.alice, "/api/nocturne/proposals");
      expect(response.statusCode, response.body).toBe(200);
      const listed = response.json() as Array<{
        id: string;
        body: NocturneProposalBody;
      }>;
      expect(listed.map(({ id }) => id)).toEqual([
        scoredHigh,
        unscored,
        scoredZero,
      ]);
      expect(listed[0].body.decision_score).toEqual(scored(2));
      expect(listed[1].body).not.toHaveProperty("decision_score");
    });
  });

  describe("labels keep what their item is", () => {
    const stored = async (targetId: string) => {
      const [row] = await db
        .select({
          canonicalRepo: schema.nocturneLabelsTable.canonicalRepo,
          pieces: schema.nocturneLabelsTable.pieces,
        })
        .from(schema.nocturneLabelsTable)
        .where(eq(schema.nocturneLabelsTable.targetId, targetId));
      return row && { ...row, pieces: row.pieces && sortPieces(row.pieces) };
    };
    // A label keeps each piece's prompts, which a CLI's record does not name.
    const snapshot = (...refs: Array<[{ id: string }, string]>) =>
      pieces(...refs).map((piece) => ({
        ...piece,
        promptHashes: null,
        intentPrompts: null,
      }));
    // An insight's pieces are its records', which name the prompts they
    // reviewed: none in these fixtures.
    const recordSnapshot = (...refs: Array<[{ id: string }, string]>) =>
      snapshot(...refs).map((piece) => ({ ...piece, promptHashes: [] }));

    test("a proposal's label keeps its repo and pieces as read when labeled, and again when relabeled", async () => {
      await sendSessions();
      const runId = await run();
      const proposal = await propose({
        runId,
        citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
      });

      expect(
        (await label(ctx.alice, "proposal", proposal, "bad", "Not ours"))
          .statusCode,
      ).toBe(200);
      expect(await stored(proposal)).toEqual({
        canonicalRepo: REPO,
        pieces: snapshot([ctx.bob, "b1"], [ctx.alice, "s1"]),
      });

      // Bob's piece is withdrawn: the proposal rests on Alice's alone now.
      await db.insert(schema.nocturneTombstonesTable).values({
        organizationId: ctx.organizationId,
        userId: ctx.bob.id,
        pieceKey: "b1",
        reason: "deleted",
      });
      expect(
        (await label(ctx.alice, "proposal", proposal, "bad", "Still not"))
          .statusCode,
      ).toBe(200);
      expect(await stored(proposal)).toEqual({
        canonicalRepo: REPO,
        pieces: snapshot([ctx.alice, "s1"]),
      });
    });

    test("an insight's label keeps its repo and its entries' pieces", async () => {
      await sendSessions();
      const insight = await ctx.makeInsight({
        runId: await run(),
        entries: [
          { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "p0" },
          { recordId: await ctx.recordId(ctx.bob, "b2"), entryId: "t0" },
        ],
      });

      expect(
        (await label(ctx.carol, "insight", insight, "bad", "Noise")).statusCode,
      ).toBe(200);
      expect(await stored(insight)).toEqual({
        canonicalRepo: REPO,
        pieces: recordSnapshot([ctx.bob, "b2"], [ctx.alice, "s1"]),
      });
    });

    test("an insight's label keeps the prompts its entries come from, and the feedback compares by them only when every piece knows its own", async () => {
      await sendSessions();
      // What the Miner names on the entries it mines.
      const name = async (
        user: { id: string },
        sessionId: string,
        prompts: Record<string, NocturnePromptHash[]>,
      ) => {
        const table = schema.nocturneRecordsTable;
        const where = and(
          eq(table.userId, user.id),
          eq(table.sessionId, sessionId),
        );
        const [record] = await db
          .select({ tasks: table.tasks, problems: table.problems })
          .from(table)
          .where(where);
        const named = <E extends { id: string }>(entries: E[]) =>
          entries.map((e) =>
            prompts[e.id] ? { ...e, promptHashes: prompts[e.id] } : e,
          );
        await nocturneTransaction((tx) =>
          tx
            .update(table)
            .set({
              tasks: named(record.tasks),
              problems: named(record.problems),
            })
            .where(where),
        );
      };
      await name(ctx.alice, "s1", { p0: hashes("h2", "h1") });
      await name(ctx.bob, "b2", { t0: hashes("h9") });
      // Bob's prompts that hash like Alice's: a prompt hash does not name its person.
      await name(ctx.bob, "b1", { t0: hashes("h1", "h2") });
      const runId = await run();
      const known = await ctx.makeInsight({
        runId,
        entries: [
          { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "p0" },
          { recordId: await ctx.recordId(ctx.bob, "b2"), entryId: "t0" },
        ],
      });
      // Alice's task of s1 names no prompt: her piece's are unknown.
      const partly = await ctx.makeInsight({
        runId,
        what: "The suite is slow",
        entries: [
          { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "p0" },
          { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "t0" },
          { recordId: await ctx.recordId(ctx.bob, "b2"), entryId: "t0" },
        ],
      });
      const hers = await ctx.makeInsight({
        runId,
        what: "Hers",
        entries: [
          { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "p0" },
        ],
      });
      const his = await ctx.makeInsight({
        runId,
        what: "His",
        entries: [
          { recordId: await ctx.recordId(ctx.bob, "b1"), entryId: "t0" },
        ],
      });
      for (const insight of [known, partly, hers, his]) {
        expect(
          (await label(ctx.carol, "insight", insight, "bad", "Noise"))
            .statusCode,
        ).toBe(200);
      }

      expect((await stored(known))?.pieces).toEqual(
        recordSnapshot([ctx.bob, "b2"], [ctx.alice, "s1"]).map((piece) => ({
          ...piece,
          intentPrompts: piece.pieceKey === "s1" ? ["h1", "h2"] : ["h9"],
        })),
      );
      const { dismissed } = await nocturneFeedback.forCuratorScope({
        organizationId: ctx.organizationId,
        canonicalRepo: REPO,
      });
      const dismissal = (id: string) => {
        const found = dismissed.find((d) => d.targetId === id);
        if (!found) throw new Error(`no dismissal of ${id}`);
        return found;
      };
      const of = (user: { id: string }, ...prompts: string[]) =>
        hashes(...prompts).map((h) => nocturneIntentPrompt(user.id, h));
      expect(dismissal(known).prompts).toEqual(
        [...of(ctx.alice, "h1", "h2"), ...of(ctx.bob, "h9")].sort(),
      );
      expect(dismissal(partly).prompts).toBeNull();
      // Equal prompt hashes of two people are not the same intent.
      const evidence = (id: string) => ({
        pieces: dismissal(id).pieces.map(nocturnePieceId),
        prompts: dismissal(id).prompts,
      });
      expect(sameIntent(evidence(hers), evidence(his))).toBe(false);
      expect(sameIntent(evidence(hers), evidence(hers))).toBe(true);
    });

    test("a deleted record leaves the labels of the proposals that cite it", async () => {
      await sendSessions();
      const runId = await run();
      const proposal = await propose({
        runId,
        citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
      });
      await label(ctx.carol, "proposal", proposal, "bad", "Not ours");

      const deleted = await ctx.app.inject({
        method: "DELETE",
        url: `/api/nocturne/records/${await ctx.recordId(ctx.alice, "s1")}`,
        headers: ctx.as(ctx.alice),
      });
      expect(deleted.statusCode, deleted.body).toBe(200);

      expect((await stored(proposal))?.pieces).toEqual(
        snapshot([ctx.bob, "b1"]),
      );
    });
  });

  describe("nocturneFeedback", () => {
    test("feeds back the bad labels on the repo asked for, of every scope and everyone, the newest first", async () => {
      await sendSessions();
      await ctx.publish(ctx.alice, [
        { sessionId: "o1", repo: "git@github.com:acme/other.git" },
      ]);
      await ctx.publish(ctx.bob, [
        { sessionId: "o2", repo: "git@github.com:acme/other.git" },
      ]);
      const runId = await run();
      const rejected = await propose({
        runId,
        changeKind: "rule",
        citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
      });
      const accepted = await propose({
        runId,
        citations: [cite(ctx.alice, "s2"), cite(ctx.bob, "b2")],
      });
      const personal = await propose({
        runId,
        scope: "personal",
        citations: [cite(ctx.alice, "s3")],
      });
      const elsewhere = await propose({
        runId,
        citations: [
          cite(ctx.alice, "o1", OTHER_REPO),
          cite(ctx.bob, "o2", OTHER_REPO),
        ],
      });
      const insight = await ctx.makeInsight({
        runId,
        what: "Preview stacks are rebuilt by hand",
        entries: [
          { recordId: await ctx.recordId(ctx.alice, "s2"), entryId: "p0" },
          { recordId: await ctx.recordId(ctx.bob, "b2"), entryId: "p0" },
        ],
      });
      await label(
        ctx.bob,
        "proposal",
        rejected,
        "bad",
        "Says nothing the README does not",
      );
      await label(ctx.carol, "proposal", accepted, "good");
      await label(ctx.alice, "proposal", personal, "bad", "Mine, and wrong");
      await label(ctx.bob, "proposal", elsewhere, "bad", "Wrong repo");
      await label(ctx.carol, "insight", insight, "bad", "Not a pattern");

      const feedback = await nocturneFeedback.forCuratorScope({
        organizationId: ctx.organizationId,
        canonicalRepo: REPO,
      });

      // The records each rests on, as a resumed Curator checks them.
      const recordIds = async (
        ...refs: Array<[{ id: string }, string]>
      ): Promise<string[]> =>
        (
          await Promise.all(
            refs.map(([user, sessionId]) => ctx.recordId(user, sessionId)),
          )
        ).sort();
      const sorted = <T extends { pieces: NocturnePieceRef[] }>(items: T[]) =>
        items.map((item) => ({ ...item, pieces: sortPieces(item.pieces) }));
      expect(sorted(feedback.rejected)).toEqual([
        {
          targetType: "insight",
          targetId: insight,
          changeKind: null,
          target: "Preview stacks are rebuilt by hand",
          feedback: "Not a pattern",
          pieces: pieces([ctx.bob, "b2"], [ctx.alice, "s2"]),
          recordIds: await recordIds([ctx.alice, "s2"], [ctx.bob, "b2"]),
          labeledAt: expect.any(Date),
        },
        {
          targetType: "proposal",
          targetId: personal,
          changeKind: "rule",
          target: "CLAUDE.md",
          feedback: "Mine, and wrong",
          pieces: pieces([ctx.alice, "s3"]),
          recordIds: await recordIds([ctx.alice, "s3"]),
          labeledAt: expect.any(Date),
        },
        {
          targetType: "proposal",
          targetId: rejected,
          changeKind: "rule",
          target: "CLAUDE.md",
          feedback: "Says nothing the README does not",
          pieces: pieces([ctx.bob, "b1"], [ctx.alice, "s1"]),
          recordIds: await recordIds([ctx.alice, "s1"], [ctx.bob, "b1"]),
          labeledAt: expect.any(Date),
        },
      ]);
      expect(sorted(feedback.dismissed)).toEqual([
        {
          targetType: "insight",
          targetId: insight,
          changeKind: null,
          target: null,
          pieces: pieces([ctx.bob, "b2"], [ctx.alice, "s2"]),
          prompts: null,
          additionalTargets: [],
          intentKey: null,
          fingerprint: null,
        },
        {
          targetType: "proposal",
          targetId: personal,
          changeKind: "rule",
          target: "CLAUDE.md",
          pieces: pieces([ctx.alice, "s3"]),
          prompts: null,
          additionalTargets: [],
          intentKey: null,
          fingerprint: null,
        },
        {
          targetType: "proposal",
          targetId: rejected,
          changeKind: "rule",
          target: "CLAUDE.md",
          pieces: pieces([ctx.bob, "b1"], [ctx.alice, "s1"]),
          prompts: null,
          additionalTargets: [],
          intentKey: null,
          fingerprint: null,
        },
      ]);
    });

    test("an exact repeat is found by fingerprint in the organization and scope, whatever its label", async ({
      makeOrganization,
    }) => {
      await sendSessions();
      const runId = await run();
      const proposal = await propose({
        runId,
        fingerprint: "fp-1",
        citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
      });
      await label(ctx.carol, "proposal", proposal, "bad", "No");
      const seen = (
        organizationId: string,
        scope: NocturneScope,
        fingerprint: string,
      ) =>
        nocturneFeedback.hasFingerprint({ organizationId, scope, fingerprint });

      expect(await seen(ctx.organizationId, "team", "fp-1")).toBe(true);
      expect(await seen(ctx.organizationId, "personal", "fp-1")).toBe(false);
      expect(await seen(ctx.organizationId, "team", "fp-2")).toBe(false);
      expect(await seen((await makeOrganization()).id, "team", "fp-1")).toBe(
        false,
      );
    });
  });
});

function sortPieces(refs: NocturnePieceRef[]): NocturnePieceRef[] {
  return [...refs].sort(
    (a, b) =>
      a.userId.localeCompare(b.userId) || a.pieceKey.localeCompare(b.pieceKey),
  );
}
