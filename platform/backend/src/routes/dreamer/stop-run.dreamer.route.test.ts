import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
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

  test("queues a task of the run at once, which deletes its Miner batches", async () => {
    const id = await ctx.makeRun("running");

    expect((await stop(ctx.member, id)).statusCode).toBe(200);

    const tasks = await db
      .select()
      .from(schema.tasksTable)
      .where(eq(schema.tasksTable.taskType, "dreamer_run_v2"));
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      payload: { runId: id },
      status: "pending",
    });
    expect(tasks[0].scheduledFor.getTime()).toBeLessThanOrEqual(Date.now());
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
