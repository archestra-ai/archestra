import db, { schema } from "@/database";
import { nocturnePieceId } from "@/models/nocturne-evidence";
import NocturneRunModel from "@/models/nocturne-run";
import { describe, expect, test } from "@/test";
import { nocturneProposalBody } from "@/test/nocturne-proposal-body";
import type { NocturnePieceRef } from "@/types/nocturne";
import type { RunEntry } from "../../run/state";
import { FeedbackCache, scopeFeedback } from "./feedback";

describe("scopeFeedback", () => {
  test("a personal scope over several repositories holds back its entries' repositories and its own dismissals on none", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const alice = (await makeUser()).id;
    const bob = (await makeUser()).id;
    const label = (canonicalRepo: string | null, piece: NocturnePieceRef) =>
      db.insert(schema.nocturneLabelsTable).values({
        organizationId,
        targetType: "proposal",
        targetId: crypto.randomUUID(),
        label: "bad",
        feedback: "not this",
        canonicalRepo,
        pieces: [{ ...piece, promptHashes: null }],
      });
    const own = { userId: alice, pieceKey: "s1" };
    const onApp = { userId: alice, pieceKey: "s2" };
    await label(null, own);
    await label(null, { userId: bob, pieceKey: "s3" });
    await label("github.com/acme/app", onApp);

    // One insight over both repositories has none of its own.
    const fed = await scopeFeedback({
      feedback: new FeedbackCache(organizationId),
      repo: null,
      owner: alice,
      insights: [
        {
          id: "i1",
          what: "The deploy login expires",
          kind: "problem",
          description: "",
          quotes: [],
          entries: ["github.com/acme/app", "github.com/acme/api"].map(
            (canonical_repo) => ({ canonical_repo }) as RunEntry,
          ),
          pieces: [],
          prompts: new Map(),
          owners: [alice],
          days: ["2026-12-10"],
          repo: null,
        },
      ],
    });

    expect(
      new Set(
        fed.dismissals.map((d) => [d.canonical_repo, ...d.pieces].join()),
      ),
    ).toEqual(
      new Set([
        [null, nocturnePieceId(own)].join(),
        ["github.com/acme/app", nocturnePieceId(onApp)].join(),
      ]),
    );
  });

  test("a personal scope of one repository holds back only that repository's dismissals", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const alice = (await makeUser()).id;
    await db.insert(schema.nocturneLabelsTable).values({
      organizationId,
      targetType: "proposal",
      targetId: crypto.randomUUID(),
      label: "bad",
      feedback: "not this",
      canonicalRepo: null,
      pieces: [{ userId: alice, pieceKey: "s1", promptHashes: null }],
    });

    const fed = await scopeFeedback({
      feedback: new FeedbackCache(organizationId),
      repo: null,
      owner: alice,
      insights: [
        {
          id: "i1",
          what: "The deploy login expires",
          kind: "problem",
          description: "",
          quotes: [],
          entries: [],
          pieces: [],
          prompts: new Map(),
          owners: [alice],
          days: ["2026-12-10"],
          repo: "github.com/acme/app",
        },
      ],
    });

    expect(fed.dismissals).toEqual([]);
  });

  test("a person's own handoff dismissed on one repository holds for that person in a scope of another; nobody else's does", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const alice = (await makeUser()).id;
    const bob = (await makeUser()).id;
    const run = await NocturneRunModel.create({
      organizationId,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    const dismissHandoff = async (userId: string, issue: string) => {
      const [proposal] = await db
        .insert(schema.nocturneProposalsTable)
        .values({
          organizationId,
          runId: run.id,
          changeKind: "handoff",
          scope: "personal",
          repo: null,
          target: "personal",
          intentKey: issue,
          fingerprint: `fp-${issue}`,
          body: nocturneProposalBody(),
          sessionsN: 1,
          sessionsM: 1,
          citations: [],
        })
        .returning({ id: schema.nocturneProposalsTable.id });
      await db.insert(schema.nocturneLabelsTable).values({
        organizationId,
        targetType: "proposal",
        targetId: proposal.id,
        label: "bad",
        feedback: "not this",
        canonicalRepo: "github.com/acme/app",
        pieces: [{ userId, pieceKey: `s-${issue}`, promptHashes: null }],
      });
    };
    await dismissHandoff(alice, "alice-issue");
    await dismissHandoff(bob, "bob-issue");
    const insight = {
      id: "i1",
      what: "The deploy login expires",
      kind: "problem" as const,
      description: "",
      quotes: [],
      entries: [],
      pieces: [],
      prompts: new Map(),
      owners: [alice],
      days: ["2026-12-10"],
      repo: "github.com/acme/api",
    };

    for (const scope of [
      { repo: null, owner: alice },
      { repo: "github.com/acme/api", owner: null },
    ]) {
      const fed = await scopeFeedback({
        feedback: new FeedbackCache(organizationId),
        ...scope,
        insights: [insight],
      });

      expect(fed.dismissals).toEqual([
        expect.objectContaining({
          kind: "handoff",
          destination: { kind: "personal_scope", owner: alice },
          handoff: { issue_key: "alice-issue", fingerprint: "fp-alice-issue" },
        }),
      ]);
    }
  });
});
