import { pipelineVersion } from "@archestra/dreamer-rs";
import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import { useDreamerTestApp } from "@/test/dreamer-route-app";

describe("POST /api/dreamer/runs", () => {
  const ctx = useDreamerTestApp();

  const start = (user: { id: string }) =>
    ctx.app.inject({
      method: "POST",
      url: "/api/dreamer/runs",
      headers: ctx.as(user),
    });

  test("queues a run and its task; a second start waits for it to end", async () => {
    const first = await start(ctx.admin);

    expect(first.statusCode, first.body).toBe(200);
    const run = first.json();
    expect(run).toMatchObject({
      seq: 1,
      status: "queued",
      pipelineVersion: pipelineVersion(),
      startedByUserId: ctx.admin.id,
    });
    const tasks = await db
      .select()
      .from(schema.tasksTable)
      .where(eq(schema.tasksTable.taskType, "dreamer_run"));
    expect(tasks.map((task) => task.payload)).toEqual([{ runId: run.id }]);

    const second = await start(ctx.admin);
    expect(second.statusCode).toBe(409);

    await db
      .update(schema.dreamerRunsTable)
      .set({ status: "done" })
      .where(eq(schema.dreamerRunsTable.id, run.id));
    const third = await start(ctx.admin);
    expect(third.json()).toMatchObject({ seq: 2, status: "queued" });
  });

  test("a run that stopped moving an hour ago no longer blocks a new one", async () => {
    const stuck = await ctx.makeRun();
    await db
      .update(schema.dreamerRunsTable)
      .set({
        status: "running",
        updatedAt: new Date(Date.now() - 2 * 3600_000),
      })
      .where(eq(schema.dreamerRunsTable.id, stuck));

    const response = await start(ctx.admin);

    expect(response.statusCode, response.body).toBe(200);
    const [row] = await db
      .select()
      .from(schema.dreamerRunsTable)
      .where(eq(schema.dreamerRunsTable.id, stuck));
    expect(row).toMatchObject({
      status: "failed",
      error: "The run stopped without finishing",
    });
  });

  test("only a dreamer admin starts a run: it reads everyone's records", async () => {
    const response = await start(ctx.alice);

    expect(response.statusCode).toBe(403);
  });
});
