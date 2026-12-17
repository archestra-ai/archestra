import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { TaskModel } from "@/models";
import DreamerRunModel from "@/models/dreamer-run";
import { DreamerLostClaim } from "@/models/dreamer-write";
import { describe, expect, test } from "@/test";
import { useDreamerTestApp } from "@/test/dreamer-route-app";

describe("POST /api/dreamer/runs/:id/stop", () => {
  const ctx = useDreamerTestApp();

  const stop = (user: { id: string }, id: string) =>
    ctx.app.inject({
      method: "POST",
      url: `/api/dreamer/runs/${id}/stop`,
      headers: ctx.as(user),
    });

  test("fails a running run, and its worker loses the run", async () => {
    const id = await ctx.makeRun("queued");
    const claimed = await DreamerRunModel.claim(id, { scrubbed: false });
    if (!claimed) throw new Error("the run was not claimed");

    const response = await stop(ctx.member, id);

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      status: "failed",
      error: "Stopped",
    });
    await expect(
      DreamerRunModel.admit({ id, claim: claimed.claim }),
    ).rejects.toBeInstanceOf(DreamerLostClaim);
    const [row] = await db
      .select()
      .from(schema.dreamerRunsTable)
      .where(eq(schema.dreamerRunsTable.id, id));
    expect(row).toMatchObject({ state: null, claimToken: null });
  });

  test("wakes the run's task that sleeps until its next poll", async () => {
    const id = await ctx.makeRun("running");
    const later = new Date(Date.now() + 10 * 60_000);
    const task = await TaskModel.create({
      taskType: "dreamer_run_v2",
      payload: { runId: id },
      scheduledFor: later,
    });

    expect((await stop(ctx.member, id)).statusCode).toBe(200);

    const [row] = await db
      .select()
      .from(schema.tasksTable)
      .where(eq(schema.tasksTable.id, task.id));
    expect(row.scheduledFor.getTime()).toBeLessThan(later.getTime());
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
