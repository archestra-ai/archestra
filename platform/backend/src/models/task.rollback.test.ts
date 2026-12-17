import { eq, inArray, sql } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import db, { schema } from "@/database";
import { type ClaimedTask, TaskTypeSchema } from "@/types";
import TaskModel from "./task";

// Every task type, so `dequeue` behaves like the pre-lane global FIFO for these
// tests (lane isolation is covered separately).
const ALL_LANES = TaskTypeSchema.options;

async function claimNext(): Promise<ClaimedTask> {
  const task = await TaskModel.dequeue(ALL_LANES);
  if (!task) throw new Error("Expected a pending task to claim");
  return task;
}

async function readTask(id: string) {
  const [row] = await db
    .select()
    .from(schema.tasksTable)
    .where(eq(schema.tasksTable.id, id));
  return row;
}

describe("TaskModel", () => {
  describe("create", () => {
    test("creates a task with correct defaults", async () => {
      const task = await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
      });

      expect(task.id).toBeDefined();
      expect(task.taskType).toBe("connector_sync");
      expect(task.payload).toEqual({ connectorId: "conn-1" });
      expect(task.status).toBe("pending");
      expect(task.attempt).toBe(0);
      expect(task.maxAttempts).toBe(5);
      expect(task.scheduledFor).toBeInstanceOf(Date);
      expect(task.startedAt).toBeNull();
      expect(task.completedAt).toBeNull();
      expect(task.lastError).toBeNull();
    });
  });

  describe("dequeue", () => {
    test("dequeues a pending task", async () => {
      const created = await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
      });

      const dequeued = await TaskModel.dequeue(ALL_LANES);

      expect(dequeued).not.toBeNull();
      expect(dequeued?.id).toBe(created.id);
      expect(dequeued?.status).toBe("processing");
      expect(dequeued?.attempt).toBe(1);
      expect(dequeued?.startedAt).not.toBeNull();
      // The claim stamps the first heartbeat so the stuck sweep has a fresh
      // liveness baseline from second zero.
      expect(dequeued?.heartbeatAt).not.toBeNull();
    });

    test("returns null when no tasks are pending", async () => {
      const result = await TaskModel.dequeue(ALL_LANES);
      expect(result).toBeNull();
    });

    test("does not dequeue tasks scheduled in the future", async () => {
      const futureDate = new Date(Date.now() + 60_000);
      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
        scheduledFor: futureDate,
      });

      const result = await TaskModel.dequeue(ALL_LANES);
      expect(result).toBeNull();
    });
  });

  describe("complete", () => {
    test("sets status to completed with completedAt", async () => {
      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
      });
      const task = await claimNext();

      const completed = await TaskModel.complete(task.claim);

      expect(completed).not.toBeNull();
      expect(completed?.status).toBe("completed");
      expect(completed?.completedAt).toBeInstanceOf(Date);
    });

    test("is a no-op for a claim the task was since reclaimed from", async () => {
      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
      });
      const first = await claimNext();
      // The first claim is swept (as resetStuckTasks would) and reclaimed.
      await db.execute(sql`
        UPDATE tasks SET status = 'pending', scheduled_for = NOW() - INTERVAL '1 minute'
        WHERE id = ${first.id}
      `);
      const second = await claimNext();
      expect(second.claim.generation).not.toBe(first.claim.generation);

      expect(await TaskModel.complete(first.claim)).toBeNull();
      expect(await TaskModel.reschedule(first.claim, new Date())).toBeNull();
      expect(await TaskModel.releaseToQueue([first.claim])).toBe(0);
      expect(
        await TaskModel.fail({
          claim: first.claim,
          error: "late",
          attempt: first.attempt,
          maxAttempts: first.maxAttempts,
        }),
      ).toBeNull();
      const row = await readTask(first.id);
      expect(row.status).toBe("processing");
      expect(row.attempt).toBe(2);
      expect(row.lastError).toBeNull();

      expect((await TaskModel.complete(second.claim))?.status).toBe(
        "completed",
      );
    });
  });

  describe("fail", () => {
    test("sets status back to pending with backoff when attempt < maxAttempts", async () => {
      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
        maxAttempts: 3,
      });
      const task = await claimNext();

      const failed = await TaskModel.fail({
        claim: task.claim,
        error: "Something went wrong",
        attempt: 1,
        maxAttempts: 3,
      });

      expect(failed).not.toBeNull();
      expect(failed?.status).toBe("pending");
      expect(failed?.lastError).toBe("Something went wrong");
      expect(failed?.scheduledFor.getTime()).toBeGreaterThan(Date.now());
    });

    test("sets status to dead when attempt >= maxAttempts", async () => {
      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
        maxAttempts: 3,
      });
      const task = await claimNext();

      const failed = await TaskModel.fail({
        claim: task.claim,
        error: "Final failure",
        attempt: 3,
        maxAttempts: 3,
      });

      expect(failed).not.toBeNull();
      expect(failed?.status).toBe("dead");
      expect(failed?.lastError).toBe("Final failure");
      expect(failed?.completedAt).toBeInstanceOf(Date);
    });
  });

  describe("resetStuckTasks", () => {
    // Simulate a stuck task: set status to processing with startedAt in the past
    async function wedgeIntoProcessing(id: string, attempt: number) {
      await db
        .update(schema.tasksTable)
        .set({
          status: "processing",
          startedAt: new Date(Date.now() - 120_000),
          attempt,
        })
        .where(eq(schema.tasksTable.id, id));
    }

    test("returns a stuck retryable task to pending with future scheduledFor", async () => {
      const task = await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
        maxAttempts: 5,
      });
      await wedgeIntoProcessing(task.id, 1);

      const transitions = await TaskModel.resetStuckTasks(60_000);

      expect(transitions).toEqual([
        { taskType: "connector_sync", periodic: false, status: "pending" },
      ]);

      const [updated] = await db
        .select()
        .from(schema.tasksTable)
        .where(eq(schema.tasksTable.id, task.id));
      expect(updated.status).toBe("pending");
      expect(updated.lastError).toBe(
        "Task timed out (worker stopped heartbeating)",
      );
      expect(updated.scheduledFor.getTime()).toBeGreaterThan(Date.now());
    });

    test("marks a stuck task with exhausted attempts as dead", async () => {
      const task = await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
        maxAttempts: 3,
      });
      await wedgeIntoProcessing(task.id, 3);

      const transitions = await TaskModel.resetStuckTasks(60_000);

      expect(transitions).toEqual([
        { taskType: "connector_sync", periodic: false, status: "dead" },
      ]);

      const [updated] = await db
        .select()
        .from(schema.tasksTable)
        .where(eq(schema.tasksTable.id, task.id));
      expect(updated.status).toBe("dead");
      expect(updated.lastError).toBe(
        "Task timed out (worker stopped heartbeating)",
      );
      expect(updated.completedAt).toBeInstanceOf(Date);
    });

    test("retries an exhausted embedding task until its connector outcome is recorded", async () => {
      const task = await TaskModel.create({
        taskType: "batch_embedding",
        payload: {
          connectorRunId: "00000000-0000-0000-0000-000000000001",
          documentIds: ["doc-1"],
        },
        maxAttempts: 3,
      });
      await wedgeIntoProcessing(task.id, 3);

      const transitions = await TaskModel.resetStuckTasks(60_000);

      expect(transitions).toEqual([
        { taskType: "batch_embedding", periodic: false, status: "pending" },
      ]);
      const [updated] = await db
        .select()
        .from(schema.tasksTable)
        .where(eq(schema.tasksTable.id, task.id));
      expect(updated.status).toBe("pending");
    });

    test("still retries after outcome accounting so connector finalization can finish", async () => {
      const task = await TaskModel.create({
        taskType: "batch_embedding",
        payload: {
          connectorRunId: "00000000-0000-0000-0000-000000000001",
          connectorRunOutcomeRecorded: true,
          documentIds: ["doc-1"],
        },
        maxAttempts: 3,
      });
      await wedgeIntoProcessing(task.id, 3);

      const transitions = await TaskModel.resetStuckTasks(60_000);

      expect(transitions).toEqual([
        { taskType: "batch_embedding", periodic: false, status: "pending" },
      ]);
      const [updated] = await db
        .select()
        .from(schema.tasksTable)
        .where(eq(schema.tasksTable.id, task.id));
      expect(updated.status).toBe("pending");
    });

    test("dead-letters an exhausted standalone embedding task with a null run id", async () => {
      const task = await TaskModel.create({
        taskType: "batch_embedding",
        payload: { connectorRunId: null, documentIds: ["doc-1"] },
        maxAttempts: 3,
      });
      await wedgeIntoProcessing(task.id, 3);

      const transitions = await TaskModel.resetStuckTasks(60_000);

      expect(transitions).toEqual([
        { taskType: "batch_embedding", periodic: false, status: "dead" },
      ]);
    });

    test("reports the periodic flag on dead transitions", async () => {
      const task = await TaskModel.create({
        taskType: "check_due_connectors",
        payload: {},
        maxAttempts: 1,
        periodic: true,
      });
      await wedgeIntoProcessing(task.id, 1);

      const transitions = await TaskModel.resetStuckTasks(60_000);

      expect(transitions).toEqual([
        { taskType: "check_due_connectors", periodic: true, status: "dead" },
      ]);
    });

    test("ignores processing tasks within the timeout", async () => {
      const task = await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
      });
      await db
        .update(schema.tasksTable)
        .set({ status: "processing", startedAt: new Date(), attempt: 1 })
        .where(eq(schema.tasksTable.id, task.id));

      const transitions = await TaskModel.resetStuckTasks(60_000);

      expect(transitions).toEqual([]);
      const [updated] = await db
        .select()
        .from(schema.tasksTable)
        .where(eq(schema.tasksTable.id, task.id));
      expect(updated.status).toBe("processing");
    });

    test("does not sweep a long-running task whose heartbeat is fresh", async () => {
      // A healthy task's duration is unbounded — its worker renews
      // heartbeat_at every poll tick. Only a stale heartbeat (dead worker)
      // makes a task stuck; started_at age alone means nothing.
      const task = await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
      });
      await db.execute(sql`
        UPDATE tasks SET status = 'processing', attempt = 1,
          started_at = NOW() - INTERVAL '2 hours',
          heartbeat_at = NOW()
        WHERE id = ${task.id}
      `);

      const transitions = await TaskModel.resetStuckTasks(60_000);

      expect(transitions).toEqual([]);
      const [row] = await db
        .select()
        .from(schema.tasksTable)
        .where(eq(schema.tasksTable.id, task.id));
      expect(row.status).toBe("processing");
      expect(row.lastError).toBeNull();
    });

    test("compares started_at against the DB clock, not the host clock", async () => {
      // started_at is stamped with the DB clock, so both rows anchor to it via
      // NOW(). This pins the sweep to a server-side cutoff: the old
      // client-computed Date cutoff was serialized in the host timezone, which
      // on a UTC+2+ host shifted the window enough to flag EVERY in-flight
      // task (each ended up with a bogus "stuck" error and a duplicate
      // dequeue) — while a US-timezone host would recover real zombies hours
      // late.
      const fresh = await TaskModel.create({
        taskType: "permission_sync",
        payload: { connectorId: "conn-fresh" },
      });
      const stale = await TaskModel.create({
        taskType: "permission_sync",
        payload: { connectorId: "conn-stale" },
      });
      await db.execute(sql`
        UPDATE tasks SET status = 'processing', attempt = 1,
          started_at = NOW() - INTERVAL '5 minutes'
        WHERE id = ${fresh.id}
      `);
      await db.execute(sql`
        UPDATE tasks SET status = 'processing', attempt = 1,
          started_at = NOW() - INTERVAL '2 hours'
        WHERE id = ${stale.id}
      `);

      const transitions = await TaskModel.resetStuckTasks(60 * 60 * 1000);

      expect(transitions).toEqual([
        { taskType: "permission_sync", periodic: false, status: "pending" },
      ]);
      const [freshRow] = await db
        .select()
        .from(schema.tasksTable)
        .where(eq(schema.tasksTable.id, fresh.id));
      expect(freshRow.status).toBe("processing");
      expect(freshRow.lastError).toBeNull();
      const [staleRow] = await db
        .select()
        .from(schema.tasksTable)
        .where(eq(schema.tasksTable.id, stale.id));
      expect(staleRow.status).toBe("pending");
    });
  });

  describe("renewHeartbeats", () => {
    test("refreshes processing tasks and leaves other statuses untouched", async () => {
      const inFlight = await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
      });
      const queued = await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-2" },
      });
      const inFlightClaim = (await claimNext()).claim;
      const queuedClaim = (await claimNext()).claim;
      await TaskModel.releaseToQueue([queuedClaim]);
      // A heartbeat aged past any sweep timeout, as if the row sat untouched.
      await db.execute(sql`
        UPDATE tasks SET heartbeat_at = NOW() - INTERVAL '10 minutes'
        WHERE id = ${inFlight.id}
      `);

      await TaskModel.renewHeartbeats([inFlightClaim, queuedClaim]);

      // DB-clock-safe assertion: a renewed heartbeat no longer looks stuck.
      expect(await TaskModel.resetStuckTasks(60_000)).toEqual([]);
      expect((await readTask(inFlight.id)).status).toBe("processing");
      expect((await readTask(queued.id)).heartbeatAt).toBeNull();
    });

    test("a lost claim does not keep the new owner's row alive", async () => {
      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
      });
      const lost = await claimNext();
      await db.execute(sql`
        UPDATE tasks SET status = 'pending', scheduled_for = NOW() - INTERVAL '1 minute'
        WHERE id = ${lost.id}
      `);
      await claimNext();
      await db.execute(sql`
        UPDATE tasks SET heartbeat_at = NOW() - INTERVAL '10 minutes'
        WHERE id = ${lost.id}
      `);

      await TaskModel.renewHeartbeats([lost.claim]);

      expect(await TaskModel.resetStuckTasks(60_000)).toHaveLength(1);
    });
  });

  describe("findActivePayloadValues", () => {
    test("returns payload values for pending and processing tasks of the given type", async () => {
      // Oldest task first so dequeue() flips exactly this one to processing.
      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-processing" },
      });
      await TaskModel.dequeue(ALL_LANES);

      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-pending" },
      });

      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-completed" },
        status: "completed",
      });

      await TaskModel.create({
        taskType: "schedule_trigger_run_execute",
        payload: { triggerId: "trig-1" },
      });

      const connectorIds = await TaskModel.findActivePayloadValues(
        "connector_sync",
        "connectorId",
      );
      expect(connectorIds).toEqual(
        new Set(["conn-processing", "conn-pending"]),
      );

      const triggerIds = await TaskModel.findActivePayloadValues(
        "schedule_trigger_run_execute",
        "triggerId",
      );
      expect(triggerIds).toEqual(new Set(["trig-1"]));
    });

    test("returns an empty set when no active tasks match", async () => {
      const result = await TaskModel.findActivePayloadValues(
        "connector_sync",
        "connectorId",
      );
      expect(result).toEqual(new Set());
    });
  });

  describe("releaseToQueue", () => {
    test("resets processing tasks to pending with decremented attempt", async () => {
      const task = await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
        maxAttempts: 5,
      });

      // Simulate dequeue (sets status to processing, attempt to 1)
      const dequeued = await claimNext();
      expect(dequeued.status).toBe("processing");
      expect(dequeued.attempt).toBe(1);

      const released = await TaskModel.releaseToQueue([dequeued.claim]);
      expect(released).toBe(1);

      // Verify the task was reset
      const [updated] = await db
        .select()
        .from(schema.tasksTable)
        .where(eq(schema.tasksTable.id, task.id));

      expect(updated.status).toBe("pending");
      expect(updated.startedAt).toBeNull();
      expect(updated.attempt).toBe(0);
      expect(updated.scheduledFor).toBeInstanceOf(Date);
      // scheduledFor should be close to now (within 5 seconds)
      expect(
        Math.abs(updated.scheduledFor.getTime() - Date.now()),
      ).toBeLessThan(5000);
    });

    test("does not affect tasks that are not in processing status", async () => {
      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
      });
      const task = await claimNext();
      expect(await TaskModel.releaseToQueue([task.claim])).toBe(1);
      // Task is back in 'pending' status — should not be released again
      const released = await TaskModel.releaseToQueue([task.claim]);
      expect(released).toBe(0);
    });

    test("does not affect completed tasks", async () => {
      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
      });
      const task = await claimNext();
      await TaskModel.complete(task.claim);

      const released = await TaskModel.releaseToQueue([task.claim]);
      expect(released).toBe(0);
    });

    test("returns 0 for empty ids array", async () => {
      const released = await TaskModel.releaseToQueue([]);
      expect(released).toBe(0);
    });

    test("handles multiple tasks at once", async () => {
      const task1 = await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
      });
      const task2 = await TaskModel.create({
        taskType: "batch_embedding",
        payload: { documentIds: ["d1"] },
      });

      // Dequeue both
      const claim1 = (await claimNext()).claim;
      const claim2 = (await claimNext()).claim;

      const released = await TaskModel.releaseToQueue([claim1, claim2]);
      expect(released).toBe(2);

      const rows = await db
        .select()
        .from(schema.tasksTable)
        .where(inArray(schema.tasksTable.id, [task1.id, task2.id]));
      for (const row of rows) {
        expect(row.status).toBe("pending");
        expect(row.attempt).toBe(0);
      }
    });

    test("decrements each task's own attempt in a mixed batch", async () => {
      const task1 = await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
      });
      const task2 = await TaskModel.create({
        taskType: "batch_embedding",
        payload: { documentIds: ["d1"] },
      });

      const claim1 = (await claimNext()).claim;
      const claim2 = (await claimNext()).claim;
      // Simulate a task on a later retry so batch rows carry different attempts
      await db
        .update(schema.tasksTable)
        .set({ attempt: 3 })
        .where(eq(schema.tasksTable.id, task2.id));

      const released = await TaskModel.releaseToQueue([claim1, claim2]);
      expect(released).toBe(2);

      const rows = await db
        .select()
        .from(schema.tasksTable)
        .where(inArray(schema.tasksTable.id, [task1.id, task2.id]));
      const byId = new Map(rows.map((r) => [r.id, r]));
      expect(byId.get(task1.id)?.attempt).toBe(0);
      expect(byId.get(task2.id)?.attempt).toBe(2);
    });

    test("clamps attempt at 0 when releasing", async () => {
      const task = await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
      });
      const { claim } = await claimNext();
      // Force the edge: a processing task whose attempt is already 0
      await db
        .update(schema.tasksTable)
        .set({ attempt: 0 })
        .where(eq(schema.tasksTable.id, task.id));

      const released = await TaskModel.releaseToQueue([claim]);
      expect(released).toBe(1);

      const [updated] = await db
        .select()
        .from(schema.tasksTable)
        .where(eq(schema.tasksTable.id, task.id));
      expect(updated.attempt).toBe(0);
      expect(updated.status).toBe("pending");
    });
  });

  describe("hasPendingOrProcessing", () => {
    test("returns true when a matching task exists", async () => {
      await TaskModel.create({
        taskType: "connector_sync",
        payload: { connectorId: "conn-123" },
      });

      const result = await TaskModel.hasPendingOrProcessing(
        "connector_sync",
        "conn-123",
      );
      expect(result).toBe(true);
    });

    test("returns false when no matching task exists", async () => {
      const result = await TaskModel.hasPendingOrProcessing(
        "connector_sync",
        "conn-nonexistent",
      );
      expect(result).toBe(false);
    });
  });

  describe("hasPendingOrProcessingByType", () => {
    test("returns true when a pending task of that type exists", async () => {
      await TaskModel.create({
        taskType: "check_due_connectors",
        payload: {},
      });

      const result = await TaskModel.hasPendingOrProcessingByType(
        "check_due_connectors",
      );
      expect(result).toBe(true);
    });

    test("returns false when no task of that type exists", async () => {
      const result = await TaskModel.hasPendingOrProcessingByType(
        "check_due_connectors",
      );
      expect(result).toBe(false);
    });

    test("returns false when task of that type is completed", async () => {
      await TaskModel.create({
        taskType: "check_due_connectors",
        payload: {},
      });
      await TaskModel.complete((await claimNext()).claim);

      const result = await TaskModel.hasPendingOrProcessingByType(
        "check_due_connectors",
      );
      expect(result).toBe(false);
    });
  });
});
