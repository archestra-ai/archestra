import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import { useDreamerTestApp } from "@/test/dreamer-route-app";

describe("PUT and DELETE /api/dreamer/labels", () => {
  const ctx = useDreamerTestApp();

  const put = (user: { id: string }, payload: object) =>
    ctx.app.inject({
      method: "PUT",
      url: "/api/dreamer/labels",
      headers: ctx.as(user),
      payload,
    });

  /** A shared insight of Alice's session, which everyone sees. */
  /** A shared insight: its entries come from two people. */
  async function seedInsight() {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);
    await ctx.send(ctx.bob, [{ sessionId: "s2" }]);
    return ctx.makeInsight({
      runId: await ctx.makeRun(),
      entries: [
        { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "p0" },
        { recordId: await ctx.recordId(ctx.bob, "s2"), entryId: "p0" },
      ],
    });
  }

  test("Bad without feedback is refused", async () => {
    const insightId = await seedInsight();

    for (const feedback of [undefined, "", "   "]) {
      const response = await put(ctx.alice, {
        targetType: "insight",
        targetId: insightId,
        label: "bad",
        feedback,
      });
      expect(response.statusCode, response.body).toBe(400);
    }
  });

  test("only insights and proposals take a label, not lessons", async () => {
    const insightId = await seedInsight();
    const lessonId = await ctx.makeLesson({
      runId: await ctx.makeRun(),
      scope: "team",
      insightIds: [insightId],
    });

    const response = await put(ctx.alice, {
      targetType: "lesson",
      targetId: lessonId,
      label: "good",
    });

    expect(response.statusCode).toBe(400);
  });

  test("an item has one label, shared by everyone: the last one set", async () => {
    const insightId = await seedInsight();

    const good = await put(ctx.alice, {
      targetType: "insight",
      targetId: insightId,
      label: "good",
    });
    expect(good.statusCode, good.body).toBe(200);
    const bad = await put(ctx.carol, {
      targetType: "insight",
      targetId: insightId,
      label: "bad",
      feedback: "Two different problems",
    });
    expect(bad.json()).toMatchObject({
      targetType: "insight",
      targetId: insightId,
      label: "bad",
      feedback: "Two different problems",
      userId: ctx.carol.id,
      userName: "Carol",
    });

    expect(await db.select().from(schema.dreamerLabelsTable)).toHaveLength(1);
    const listed = await ctx.app.inject({
      method: "GET",
      url: "/api/dreamer/insights",
      headers: ctx.as(ctx.alice),
    });
    expect(listed.json()).toEqual([
      expect.objectContaining({
        id: insightId,
        label: expect.objectContaining({ label: "bad", userId: ctx.carol.id }),
      }),
    ]);
  });

  test("only someone who sees the item may label it or clear its label", async () => {
    // Personal: only from Alice's sessions, so only Alice sees it.
    await ctx.send(ctx.alice, [
      { sessionId: "s1", repo: "archestra" },
      { sessionId: "s2", repo: "docs" },
    ]);
    const insightId = await ctx.makeInsight({
      runId: await ctx.makeRun(),
      entries: [
        { recordId: await ctx.recordId(ctx.alice, "s1"), entryId: "p0" },
        { recordId: await ctx.recordId(ctx.alice, "s2"), entryId: "p0" },
      ],
    });
    await put(ctx.alice, {
      targetType: "insight",
      targetId: insightId,
      label: "good",
    });

    const labelled = await put(ctx.bob, {
      targetType: "insight",
      targetId: insightId,
      label: "good",
    });
    expect(labelled.statusCode).toBe(404);
    const clearedByBob = await ctx.app.inject({
      method: "DELETE",
      url: `/api/dreamer/labels/insight/${insightId}`,
      headers: ctx.as(ctx.bob),
    });
    expect(clearedByBob.statusCode).toBe(404);

    const cleared = await ctx.app.inject({
      method: "DELETE",
      url: `/api/dreamer/labels/insight/${insightId}`,
      headers: ctx.as(ctx.alice),
    });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(await db.select().from(schema.dreamerLabelsTable)).toEqual([]);
  });
});
