import db, { schema } from "@/database";
import { dreamerPieceId } from "@/models/dreamer-evidence";
import { describe, expect, test } from "@/test";
import type { DreamerPieceRef } from "@/types/dreamer";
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
    const label = (canonicalRepo: string | null, piece: DreamerPieceRef) =>
      db.insert(schema.dreamerLabelsTable).values({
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
        [null, dreamerPieceId(own)].join(),
        ["github.com/acme/app", dreamerPieceId(onApp)].join(),
      ]),
    );
  });

  test("a personal scope of one repository holds back only that repository's dismissals", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const alice = (await makeUser()).id;
    await db.insert(schema.dreamerLabelsTable).values({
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
});
