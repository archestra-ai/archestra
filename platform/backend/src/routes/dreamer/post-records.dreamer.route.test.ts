import { eq } from "drizzle-orm";
import config from "@/config";
import db, { schema } from "@/database";
import dreamerRoutes from "@/routes/dreamer/dreamer.routes";
import { describe, expect, test } from "@/test";
import { authenticatedRouteApp } from "@/test/authenticated-route-app";
import { dreamerRecord, useDreamerTestApp } from "@/test/dreamer-route-app";

describe("POST /api/dreamer/records", () => {
  const ctx = useDreamerTestApp();

  test("a session sent twice keeps one record, of the user who sent it", async () => {
    const first = await ctx.send(ctx.alice, [
      // A body cannot say whose session it is.
      { sessionId: "s1", userId: ctx.bob.id },
    ]);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toEqual({ created: 1, updated: 0, ignored: 0 });

    const second = await ctx.send(ctx.alice, [
      { sessionId: "s1", title: "Fix the flaky build, take two" },
      { sessionId: "s2" },
    ]);
    expect(second.json()).toEqual({ created: 1, updated: 1, ignored: 0 });

    const rows = await db
      .select()
      .from(schema.dreamerRecordsTable)
      .where(eq(schema.dreamerRecordsTable.sessionId, "s1"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      userId: ctx.alice.id,
      organizationId: ctx.organizationId,
      title: "Fix the flaky build, take two",
    });
  });

  test("the same session id of another person is their own record", async () => {
    await ctx.send(ctx.alice, [{ sessionId: "s1" }]);

    const response = await ctx.send(ctx.bob, [{ sessionId: "s1" }]);

    expect(response.json()).toEqual({ created: 1, updated: 0, ignored: 0 });
  });

  test("refuses a skipped session: private sessions never reach Archestra", async () => {
    for (const skipped of ["private", null]) {
      const response = await ctx.app.inject({
        method: "POST",
        url: "/api/dreamer/records",
        headers: ctx.as(ctx.alice),
        payload: [
          dreamerRecord({ sessionId: "s1" }),
          { ...dreamerRecord({ sessionId: "s2" }), skipped },
        ],
      });
      expect(response.statusCode).toBe(400);
    }
    expect(await db.select().from(schema.dreamerRecordsTable)).toEqual([]);
  });

  test("refuses a batch that names a session twice, or repeats an entry id", async () => {
    const twice = await ctx.send(ctx.alice, [
      { sessionId: "s1" },
      { sessionId: "s1" },
    ]);
    expect(twice.statusCode).toBe(400);

    const repeated = await ctx.send(ctx.alice, [
      {
        sessionId: "s1",
        tasks: [
          { id: "t0", did: "one", skill: null, steps: "" },
          { id: "t0", did: "two", skill: null, steps: "" },
        ],
      },
    ]);
    expect(repeated.statusCode).toBe(400);
  });

  test("a plain member sends records and reads their own", async () => {
    const response = await ctx.send(ctx.member, [{ sessionId: "s1" }]);
    expect(response.statusCode, response.body).toBe(200);

    const listed = await ctx.app.inject({
      method: "GET",
      url: "/api/dreamer/records",
      headers: ctx.as(ctx.member),
    });
    expect(listed.json().data).toEqual([
      expect.objectContaining({ sessionId: "s1", userId: ctx.member.id }),
    ]);
  });

  test("refuses a service account: records are a person's sessions", async ({
    makeServiceAccountToken,
  }) => {
    const account = await makeServiceAccountToken({
      organizationId: ctx.organizationId,
      role: "editor",
    });

    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/dreamer/records",
      headers: { authorization: account.value },
      payload: [dreamerRecord()],
    });

    expect(response.statusCode, response.body).toBe(403);
    expect(response.json().error.message).toBe("Dreamer is for user accounts");
  });

  test("no dreamer route exists when the deployment has dreamer off", async () => {
    config.dreamer.enabled = false;
    const app = await authenticatedRouteApp({
      organizationId: ctx.organizationId,
      routes: [dreamerRoutes],
    });

    await app.ready();

    expect(app.hasRoute({ method: "POST", url: "/api/dreamer/records" })).toBe(
      false,
    );
    expect(
      ctx.app.hasRoute({ method: "POST", url: "/api/dreamer/records" }),
    ).toBe(true);
    await app.close();
  });
});
