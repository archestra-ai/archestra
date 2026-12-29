import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import NocturneRunModel from "@/models/nocturne-run";
import { NocturneLostClaim } from "@/models/nocturne-write";
import TaskModel from "@/models/task";
import { describe, expect, test } from "@/test";
import { useNocturneTestApp } from "@/test/nocturne-route-app";

describe("POST /api/nocturne/runs/:id/stop", () => {
  const ctx = useNocturneTestApp();

  const stop = (user: { id: string }, id: string) =>
    ctx.app.inject({
      method: "POST",
      url: `/api/nocturne/runs/${id}/stop`,
      headers: ctx.as(user),
    });

  test("fails a running run, and its worker loses the run", async () => {
    const id = await ctx.makeRun("queued");
    const claimed = await NocturneRunModel.claim(id, { scrubbed: false });
    if (!claimed) throw new Error("the run was not claimed");

    const response = await stop(ctx.member, id);

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      status: "failed",
      error: "Stopped",
    });
    await expect(
      NocturneRunModel.admit({ id, claim: claimed.claim }),
    ).rejects.toBeInstanceOf(NocturneLostClaim);
    const [row] = await db
      .select()
      .from(schema.nocturneRunsTable)
      .where(eq(schema.nocturneRunsTable.id, id));
    expect(row).toMatchObject({ state: null, claimToken: null });
  });

  const runTasks = () =>
    db
      .select()
      .from(schema.tasksTable)
      .where(eq(schema.tasksTable.taskType, "nocturne_run_v2"));

  test("wakes the run's task asleep until its next batch poll", async () => {
    const id = await ctx.makeRun("running");
    const later = new Date(Date.now() + 10 * 60_000);
    await TaskModel.create({
      taskType: "nocturne_run_v2",
      payload: { runId: id },
      scheduledFor: later,
    });

    expect((await stop(ctx.member, id)).statusCode).toBe(200);

    const tasks = await runTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0].scheduledFor.getTime()).toBeLessThan(later.getTime());
  });

  test("queues a task of the run when none is pending, to delete its batches", async () => {
    const id = await ctx.makeRun("running");

    expect((await stop(ctx.member, id)).statusCode).toBe(200);

    const tasks = await runTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      payload: { runId: id },
      status: "pending",
    });
  });

  test("a run that ended is not stopped", async () => {
    const id = await ctx.makeRun("done");

    const response = await stop(ctx.admin, id);

    expect(response.statusCode).toBe(409);
  });

  test("an unknown run is not found", async () => {
    const response = await stop(ctx.admin, crypto.randomUUID());

    expect(response.statusCode).toBe(404);
  });
});
