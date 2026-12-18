import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import type { InsightEvidence } from "./evidence";
import { FeedbackCache, scopeFeedback } from "./feedback";

describe("scopeFeedback", () => {
  test("a personal scope over several repositories holds back what was dismissed on none: its own drafts have none", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const alice = (await makeUser()).id;
    // The rejected personal draft cited both repositories: it had none.
    await db.insert(schema.dreamerLabelsTable).values({
      organizationId,
      targetType: "proposal",
      targetId: crypto.randomUUID(),
      label: "bad",
      feedback: "not this",
      canonicalRepo: null,
      pieces: [
        { userId: alice, pieceKey: "s1", promptHashes: null },
        { userId: alice, pieceKey: "s2", promptHashes: null },
      ],
    });
    const insight = (id: string, repo: string): InsightEvidence => ({
      id,
      what: "The deploy login expires",
      kind: "problem",
      description: "",
      quotes: [],
      entries: [],
      pieces: [],
      prompts: new Map(),
      owners: [alice],
      days: ["2026-12-10"],
      repo,
    });

    const fed = await scopeFeedback({
      feedback: new FeedbackCache(organizationId),
      repo: null,
      insights: [
        insight("i1", "github.com/acme/app"),
        insight("i2", "github.com/acme/api"),
      ],
    });

    expect(fed.dismissals.map((d) => d.canonical_repo)).toContain(null);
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
