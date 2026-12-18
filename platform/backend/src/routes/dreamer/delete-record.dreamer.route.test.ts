import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import { useDreamerTestApp } from "@/test/dreamer-route-app";

describe("DELETE /api/dreamer/records/:id", () => {
  const ctx = useDreamerTestApp();

  const remove = (user: { id: string }, id: string) =>
    ctx.app.inject({
      method: "DELETE",
      url: `/api/dreamer/records/${id}`,
      headers: ctx.as(user),
    });
  /** The ids left in the insights, lessons and proposals tables. */
  async function remaining() {
    const [insights, lessons, proposals] = await Promise.all(
      [
        schema.dreamerInsightsTable,
        schema.dreamerLessonsTable,
        schema.dreamerProposalsTable,
      ].map((table) => db.select({ id: table.id }).from(table)),
    );
    const sorted = (rows: Array<{ id: string }>) =>
      rows.map((row) => row.id).sort();
    return {
      insights: sorted(insights),
      lessons: sorted(lessons),
      proposals: sorted(proposals),
    };
  }

  test("only the record's person deletes it: others and admins get 404", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    const id = await ctx.recordId(ctx.alice, "s1");

    for (const user of [ctx.bob, ctx.carol, ctx.admin]) {
      expect((await remove(user, id)).statusCode).toBe(404);
    }
    const deleted = await remove(ctx.alice, id);

    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(await db.select().from(schema.dreamerRecordsTable)).toEqual([]);
    expect((await remove(ctx.alice, id)).statusCode).toBe(404);
  });

  test("a quote of a deleted record's entry leaves the insight that keeps others", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.carol, [{ sessionId: "s2" }]);
    const mine = await ctx.recordId(ctx.alice, "s1");
    const theirs = await ctx.recordId(ctx.carol, "s2");
    const insightId = await ctx.makeInsight({
      runId: await ctx.makeRun(),
      kind: "problem",
      entries: [
        { recordId: mine, entryId: "p0" },
        { recordId: theirs, entryId: "p0" },
      ],
      quotes: [
        { recordId: mine, entryId: "p0", text: "alice's words" },
        { recordId: theirs, entryId: "p0", text: "carol's words" },
      ],
    });

    expect((await remove(ctx.alice, mine)).statusCode).toBe(200);

    const [insight] = await db
      .select({ quotes: schema.dreamerInsightsTable.quotes })
      .from(schema.dreamerInsightsTable)
      .where(eq(schema.dreamerInsightsTable.id, insightId));
    expect(insight.quotes).toEqual([
      { recordId: theirs, entryId: "p0", text: "carol's words" },
    ]);
  });

  test("its entries leave every insight and lesson; emptied items are deleted, the others stay", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.publish(ctx.carol, [{ sessionId: "s2" }]);
    const mine = await ctx.recordId(ctx.alice, "s1");
    const theirs = await ctx.recordId(ctx.carol, "s2");
    const runId = await ctx.makeRun();
    // Only Alice's session: emptied by the delete.
    const lonely = await ctx.makeInsight({
      runId,
      entries: [{ recordId: mine, entryId: "t0" }],
    });
    const lonelyLesson = await ctx.makeLesson({
      runId,
      scope: "team",
      insightIds: [lonely],
      entries: [{ recordId: mine, entryId: "t0" }],
    });
    await ctx.makeProposal({
      runId,
      scope: "team",
      lessonIds: [lonelyLesson],
    });
    // Both sessions: keeps Carol's entries.
    const shared = await ctx.makeInsight({
      runId,
      entries: [
        { recordId: mine, entryId: "p0" },
        { recordId: theirs, entryId: "p0" },
      ],
    });
    const sharedLesson = await ctx.makeLesson({
      runId,
      scope: "team",
      insightIds: [shared],
      entries: [
        { recordId: mine, entryId: "p0" },
        { recordId: theirs, entryId: "p0" },
      ],
    });
    const sharedProposal = await ctx.makeProposal({
      runId,
      scope: "team",
      lessonIds: [sharedLesson],
    });
    // A proposal that keeps another lesson stays as it is.
    const mixedProposal = await ctx.makeProposal({
      runId,
      scope: "team",
      lessonIds: [
        await ctx.makeLesson({
          runId,
          scope: "team",
          insightIds: [lonely],
          entries: [{ recordId: mine, entryId: "t0" }],
        }),
        sharedLesson,
      ],
    });
    await ctx.app.inject({
      method: "PUT",
      url: "/api/dreamer/labels",
      headers: ctx.as(ctx.alice),
      payload: { targetType: "insight", targetId: lonely, label: "good" },
    });

    expect((await remove(ctx.alice, mine)).statusCode).toBe(200);

    expect(await remaining()).toEqual({
      insights: [shared],
      lessons: [sharedLesson],
      proposals: [sharedProposal, mixedProposal].sort(),
    });
    expect(
      await db
        .select({ recordId: schema.dreamerInsightEntriesTable.recordId })
        .from(schema.dreamerInsightEntriesTable),
    ).toEqual([{ recordId: theirs }]);
    expect(
      await db
        .select({ recordId: schema.dreamerLessonEntriesTable.recordId })
        .from(schema.dreamerLessonEntriesTable)
        .where(eq(schema.dreamerLessonEntriesTable.lessonId, sharedLesson)),
    ).toEqual([{ recordId: theirs }]);
    expect(await db.select().from(schema.dreamerLabelsTable)).toEqual([]);
  });
});
