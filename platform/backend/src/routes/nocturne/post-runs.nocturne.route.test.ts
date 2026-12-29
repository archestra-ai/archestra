import { pipelineVersion } from "@archestra/nocturne-rs";
import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import { useNocturneTestApp } from "@/test/nocturne-route-app";

describe("POST /api/nocturne/runs", () => {
  const ctx = useNocturneTestApp();

  const start = (user: { id: string }) =>
    ctx.app.inject({
      method: "POST",
      url: "/api/nocturne/runs",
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
      .where(eq(schema.tasksTable.taskType, "nocturne_run_v2"));
    expect(tasks.map((task) => task.payload)).toEqual([{ runId: run.id }]);

    const second = await start(ctx.admin);
    expect(second.statusCode).toBe(409);

    await db
      .update(schema.nocturneRunsTable)
      .set({ status: "done" })
      .where(eq(schema.nocturneRunsTable.id, run.id));
    const third = await start(ctx.admin);
    expect(third.json()).toMatchObject({ seq: 2, status: "queued" });
  });

  test("a run that stopped moving an hour ago no longer blocks a new one", async () => {
    const stuck = await ctx.makeRun();
    await db
      .update(schema.nocturneRunsTable)
      .set({
        status: "running",
        updatedAt: new Date(Date.now() - 2 * 3600_000),
      })
      .where(eq(schema.nocturneRunsTable.id, stuck));

    const response = await start(ctx.admin);

    expect(response.statusCode, response.body).toBe(200);
    const [row] = await db
      .select()
      .from(schema.nocturneRunsTable)
      .where(eq(schema.nocturneRunsTable.id, stuck));
    expect(row).toMatchObject({
      status: "failed",
      error: "The run stopped without finishing",
    });
  });

  test("anyone who reads nocturne starts a run", async () => {
    const response = await start(ctx.member);

    expect(response.statusCode, response.body).toBe(200);
  });
});
