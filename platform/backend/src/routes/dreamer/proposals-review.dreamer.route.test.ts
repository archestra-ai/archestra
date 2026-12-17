import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { dreamerFeedback } from "@/models/dreamer-feedback";
import { dreamerService } from "@/services/dreamer";
import { describe, expect, test } from "@/test";
import { useDreamerTestApp } from "@/test/dreamer-route-app";
import type {
  DreamerChangeKind,
  DreamerCitation,
  DreamerPieceRef,
  DreamerRunStatus,
  DreamerScope,
} from "@/types/dreamer";

const REPO = "github.com/archestra-ai/archestra";
const OTHER_REPO = "github.com/acme/other";

describe("proposals up for review, and what their labels feed back", () => {
  const ctx = useDreamerTestApp();

  const get = (user: { id: string }, url: string) =>
    ctx.app.inject({ method: "GET", url, headers: ctx.as(user) });
  const ids = async (user: { id: string }, url = "/api/dreamer/proposals") => {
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
      url: "/api/dreamer/labels",
      headers: ctx.as(user),
      payload: { targetType, targetId, label: value, feedback },
    });
  const cite = (
    user: { id: string },
    pieceKey: string,
    canonicalRepo: string | null = REPO,
  ): DreamerCitation => ({
    pieceKey,
    userId: user.id,
    canonicalRepo,
    day: "2026-12-01",
    contentHash: null,
  });

  /** People's pieces, in one order whatever the database's. */
  const pieces = (...refs: Array<[{ id: string }, string]>) =>
    sortPieces(refs.map(([user, pieceKey]) => ({ userId: user.id, pieceKey })));

  /** Alice's sessions s1..s3 and Bob's b1..b2, all in the fixture repo. */
  async function sendSessions() {
    await ctx.send(
      ctx.alice,
      ["s1", "s2", "s3"].map((sessionId) => ({ sessionId })),
    );
    await ctx.send(
      ctx.bob,
      ["b1", "b2"].map((sessionId) => ({ sessionId })),
    );
  }

  async function run(status: DreamerRunStatus = "done") {
    return ctx.makeRun(status);
  }

  async function propose(params: {
    runId: string;
    citations: DreamerCitation[];
    scope?: DreamerScope;
    changeKind?: DreamerChangeKind;
    target?: string;
    intentKey?: string;
    fingerprint?: string;
  }) {
    const scope = params.scope ?? "team";
    return ctx.makeProposal({
      ...params,
      scope,
      lessonIds: [
        await ctx.makeLesson({
          runId: params.runId,
          scope,
          insightIds: [],
        }),
      ],
    });
  }

  describe("GET /api/dreamer/proposals without a run", () => {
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
        await ids(ctx.carol, `/api/dreamer/proposals?runId=${first}`),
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

      expect(await ids(ctx.alice)).toEqual([hers]);
      expect(await ids(ctx.bob)).toEqual([his]);
      // A dreamer admin sees both: each still stands.
      const forAdmin = await dreamerService.listProposals({
        caller: {
          userId: ctx.admin.id,
          organizationId: ctx.organizationId,
          admin: true,
        },
      });
      expect(forAdmin.map((item) => item.id).sort()).toEqual(
        [hers, his].sort(),
      );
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

      expect(await ids(ctx.alice, "/api/dreamer/proposals?owner=mine")).toEqual(
        [mine],
      );
      expect(
        await ids(ctx.alice, "/api/dreamer/proposals?owner=shared"),
      ).toEqual([newer]);
    });
  });

  describe("labels keep what their item is", () => {
    const stored = async (targetId: string) => {
      const [row] = await db
        .select({
          scope: schema.dreamerLabelsTable.scope,
          canonicalRepo: schema.dreamerLabelsTable.canonicalRepo,
          pieces: schema.dreamerLabelsTable.pieces,
        })
        .from(schema.dreamerLabelsTable)
        .where(eq(schema.dreamerLabelsTable.targetId, targetId));
      return row && { ...row, pieces: row.pieces && sortPieces(row.pieces) };
    };
    // A label keeps each piece's prompts, which a CLI's record does not name.
    const snapshot = (...refs: Array<[{ id: string }, string]>) =>
      pieces(...refs).map((piece) => ({ ...piece, promptHashes: null }));

    test("a proposal's label keeps its scope, repo and pieces as read when labeled, and again when relabeled", async () => {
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
        scope: "team",
        canonicalRepo: REPO,
        pieces: snapshot([ctx.bob, "b1"], [ctx.alice, "s1"]),
      });

      // Bob's piece is withdrawn: the proposal is Alice's alone now.
      await db.insert(schema.dreamerTombstonesTable).values({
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
        scope: "personal",
        canonicalRepo: REPO,
        pieces: snapshot([ctx.alice, "s1"]),
      });
    });

    test("an insight's label keeps its scope, repo and its entries' pieces", async () => {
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
        scope: "team",
        canonicalRepo: REPO,
        pieces: snapshot([ctx.bob, "b2"], [ctx.alice, "s1"]),
      });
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
        url: `/api/dreamer/records/${await ctx.recordId(ctx.alice, "s1")}`,
        headers: ctx.as(ctx.alice),
      });
      expect(deleted.statusCode, deleted.body).toBe(200);

      expect((await stored(proposal))?.pieces).toEqual(
        snapshot([ctx.bob, "b1"]),
      );
    });
  });

  describe("dreamerFeedback", () => {
    test("feeds back the bad labels of the scope and repo asked for, of everyone, the newest first", async () => {
      await sendSessions();
      await ctx.send(ctx.alice, [
        { sessionId: "o1", repo: "git@github.com:acme/other.git" },
      ]);
      await ctx.send(ctx.bob, [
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
      // A label from before labels kept a scope.
      await db.insert(schema.dreamerLabelsTable).values({
        organizationId: ctx.organizationId,
        targetType: "proposal",
        targetId: crypto.randomUUID(),
        label: "bad",
        feedback: "legacy",
      });

      const feedback = await dreamerFeedback.forCuratorScope({
        organizationId: ctx.organizationId,
        scope: "team",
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
      const sorted = <T extends { pieces: DreamerPieceRef[] }>(items: T[]) =>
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
        },
        {
          targetType: "proposal",
          targetId: rejected,
          changeKind: "rule",
          target: "CLAUDE.md",
          pieces: pieces([ctx.bob, "b1"], [ctx.alice, "s1"]),
        },
      ]);

      const personalFeedback = await dreamerFeedback.forCuratorScope({
        organizationId: ctx.organizationId,
        scope: "personal",
        canonicalRepo: REPO,
      });
      expect(personalFeedback.rejected.map((item) => item.targetId)).toEqual([
        personal,
      ]);
    });

    test("a team rejection reaches the team's Curator only while its item is still the team's", async () => {
      await sendSessions();
      const runId = await run();
      const proposal = await propose({
        runId,
        changeKind: "rule",
        citations: [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")],
      });
      const insight = await ctx.makeInsight({
        runId,
        what: "Bob rebuilds his preview stack by hand",
        entries: [
          { recordId: await ctx.recordId(ctx.alice, "s2"), entryId: "p0" },
          { recordId: await ctx.recordId(ctx.bob, "b2"), entryId: "p0" },
        ],
      });
      await label(ctx.carol, "proposal", proposal, "bad", "Too vague");
      await label(ctx.carol, "insight", insight, "bad", "Not a pattern");
      const teamFeedback = () =>
        dreamerFeedback.forCuratorScope({
          organizationId: ctx.organizationId,
          scope: "team",
          canonicalRepo: REPO,
        });
      expect(
        (await teamFeedback()).rejected.map((item) => item.targetId).sort(),
      ).toEqual([insight, proposal].sort());

      // Alice withdraws her evidence: both items are Bob's alone now.
      for (const sessionId of ["s1", "s2"]) {
        const deleted = await ctx.app.inject({
          method: "DELETE",
          url: `/api/dreamer/records/${await ctx.recordId(ctx.alice, sessionId)}`,
          headers: ctx.as(ctx.alice),
        });
        expect(deleted.statusCode, deleted.body).toBe(200);
      }

      const feedback = await teamFeedback();
      expect(feedback.rejected).toEqual([]);
      // Their dismissals, which carry pieces only, still count.
      expect(feedback.dismissed.map((item) => item.targetId).sort()).toEqual(
        [insight, proposal].sort(),
      );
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
        scope: DreamerScope,
        fingerprint: string,
      ) =>
        dreamerFeedback.hasFingerprint({ organizationId, scope, fingerprint });

      expect(await seen(ctx.organizationId, "team", "fp-1")).toBe(true);
      expect(await seen(ctx.organizationId, "personal", "fp-1")).toBe(false);
      expect(await seen(ctx.organizationId, "team", "fp-2")).toBe(false);
      expect(await seen((await makeOrganization()).id, "team", "fp-1")).toBe(
        false,
      );
    });
  });
});

function sortPieces(refs: DreamerPieceRef[]): DreamerPieceRef[] {
  return [...refs].sort(
    (a, b) =>
      a.userId.localeCompare(b.userId) || a.pieceKey.localeCompare(b.pieceKey),
  );
}
