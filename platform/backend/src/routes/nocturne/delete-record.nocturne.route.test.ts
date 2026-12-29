import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import { useNocturneTestApp } from "@/test/nocturne-route-app";

describe("DELETE /api/nocturne/records/:id", () => {
  const ctx = useNocturneTestApp();

  const remove = (user: { id: string }, id: string) =>
    ctx.app.inject({
      method: "DELETE",
      url: `/api/nocturne/records/${id}`,
      headers: ctx.as(user),
    });
  /** The ids left in the insights and proposals tables. */
  async function remaining() {
    const [insights, proposals] = await Promise.all(
      [schema.nocturneInsightsTable, schema.nocturneProposalsTable].map(
        (table) => db.select({ id: table.id }).from(table),
      ),
    );
    const sorted = (rows: Array<{ id: string }>) =>
      rows.map((row) => row.id).sort();
    return { insights: sorted(insights), proposals: sorted(proposals) };
  }

  test("only the record's person deletes it: others and admins get 404", async () => {
    await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
    const id = await ctx.recordId(ctx.alice, "s1");

    for (const user of [ctx.bob, ctx.carol, ctx.admin]) {
      expect((await remove(user, id)).statusCode).toBe(404);
    }
    const deleted = await remove(ctx.alice, id);

    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(await db.select().from(schema.nocturneRecordsTable)).toEqual([]);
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
      .select({ quotes: schema.nocturneInsightsTable.quotes })
      .from(schema.nocturneInsightsTable)
      .where(eq(schema.nocturneInsightsTable.id, insightId));
    expect(insight.quotes).toEqual([
      { recordId: theirs, entryId: "p0", text: "carol's words" },
    ]);
  });

  test("its entries leave every insight; emptied insights and proposals left with no citation are deleted, the others stay", async () => {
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
    await ctx.makeProposal({ runId, scope: "team", insightIds: [lonely] });
    // Both sessions: keeps Carol's entries.
    const shared = await ctx.makeInsight({
      runId,
      entries: [
        { recordId: mine, entryId: "p0" },
        { recordId: theirs, entryId: "p0" },
      ],
    });
    const sharedProposal = await ctx.makeProposal({
      runId,
      scope: "team",
      insightIds: [shared],
    });
    // Made from the emptied insight too, but still citing Carol's session.
    const mixedProposal = await ctx.makeProposal({
      runId,
      scope: "team",
      insightIds: [lonely, shared],
    });
    await ctx.app.inject({
      method: "PUT",
      url: "/api/nocturne/labels",
      headers: ctx.as(ctx.alice),
      payload: { targetType: "insight", targetId: lonely, label: "good" },
    });

    expect((await remove(ctx.alice, mine)).statusCode).toBe(200);

    expect(await remaining()).toEqual({
      insights: [shared],
      proposals: [sharedProposal, mixedProposal].sort(),
    });
    expect(
      await db
        .select({ recordId: schema.nocturneInsightEntriesTable.recordId })
        .from(schema.nocturneInsightEntriesTable),
    ).toEqual([{ recordId: theirs }]);
    const links = schema.nocturneProposalInsightsTable;
    expect(
      await db
        .select({ proposalId: links.proposalId })
        .from(links)
        .where(eq(links.insightId, shared))
        .orderBy(links.proposalId),
    ).toEqual(
      [sharedProposal, mixedProposal]
        .sort()
        .map((proposalId) => ({ proposalId })),
    );
    expect(
      await db.select().from(links).where(eq(links.insightId, lonely)),
    ).toEqual([]);
    expect(await db.select().from(schema.nocturneLabelsTable)).toEqual([]);
  });
});
