import { vi } from "vitest";

// Mock config (poll interval / concurrency / shutdown timeout are read at
// startWorker/stopWorker time; the canonical factory keeps the rest of config
// real). Config is a process-boundary concern, not a database interface.
vi.mock("@/config", async () =>
  (await import("@/test/mocks/config")).configModuleMock({
    kb: {
      taskWorkerPollIntervalSeconds: 1,
      taskWorkerMaxConcurrent: 2,
      taskWorkerShutdownTimeoutSeconds: 5,
    },
  }),
);

// Mock observability metrics (avoid importing tracing which requires config.observability.otel)
vi.mock("@/observability/metrics", () => ({
  taskQueue: {
    reportTaskEnqueued: vi.fn(),
    reportTaskCompleted: vi.fn(),
    reportTaskFailed: vi.fn(),
    reportTaskDead: vi.fn(),
    reportActiveTaskChange: vi.fn(),
    reportStuckTasksReset: vi.fn(),
  },
}));

// Import after mocks are set up
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import db, { schema } from "@/database";
import { TaskModel } from "@/models";
import type { InsertTask, Task } from "@/types";
import { TaskInterruptedByShutdownError } from "./task-interrupted-error";
import { TaskQueueService, taskQueueService } from "./task-queue";
import { TaskReschedule } from "./task-reschedule";

// Seeds a real task row. scheduledFor defaults to the past so the worker's
// `scheduled_for <= NOW()` dequeue picks it up immediately.
async function seedTask(overrides: Partial<InsertTask> = {}): Promise<Task> {
  return await TaskModel.create({
    taskType: "connector_sync",
    payload: { connectorId: "conn-1" },
    scheduledFor: new Date(Date.now() - 60_000),
    ...overrides,
  });
}

async function getTask(id: string): Promise<Task | undefined> {
  const [row] = await db
    .select()
    .from(schema.tasksTable)
    .where(eq(schema.tasksTable.id, id));
  return row;
}

// As if the worker stopped heartbeating long past any sweep timeout.
async function ageHeartbeat(id: string): Promise<void> {
  await db.execute(sql`
    UPDATE tasks SET heartbeat_at = NOW() - INTERVAL '10 minutes'
    WHERE id = ${id}
  `);
}

async function countTasks(
  where: Partial<Pick<Task, "taskType" | "status">>,
): Promise<number> {
  const rows = await db.select().from(schema.tasksTable);
  return rows.filter(
    (r) =>
      (where.taskType === undefined || r.taskType === where.taskType) &&
      (where.status === undefined || r.status === where.status),
  ).length;
}

describe("TaskQueueService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await taskQueueService.stopWorker();
    vi.useRealTimers();
    // Restore any vi.spyOn(TaskModel, ...) fault-injection so a rejecting
    // create() doesn't leak into later (shuffled-order) tests.
    vi.restoreAllMocks();
  });

  describe("enqueue", () => {
    test("persists a task with the given params and returns its id", async () => {
      const id = await taskQueueService.enqueue({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
      });

      const task = await getTask(id);
      expect(task?.taskType).toBe("connector_sync");
      expect(task?.payload).toEqual({ connectorId: "conn-1" });
      expect(task?.maxAttempts).toBe(5);
    });

    test("persists custom maxAttempts when provided", async () => {
      const id = await taskQueueService.enqueue({
        taskType: "batch_embedding",
        payload: { documentIds: ["d1"] },
        maxAttempts: 3,
      });

      const task = await getTask(id);
      expect(task?.maxAttempts).toBe(3);
      expect(task?.payload).toEqual({ documentIds: ["d1"] });
    });
  });

  describe("handler registration and dispatch", () => {
    test("registered handler is called with task payload and task completes", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      const task = await seedTask({
        taskType: "connector_sync",
        payload: { connectorId: "conn-99" },
      });

      taskQueueService.registerHandler("connector_sync", handler);
      taskQueueService.startWorker();

      await vi.advanceTimersByTimeAsync(1000);

      expect(handler).toHaveBeenCalledWith(
        { connectorId: "conn-99" },
        expect.objectContaining({ taskId: task.id }),
      );
      expect((await getTask(task.id))?.status).toBe("completed");
    });

    test("fails task when no handler is registered for task type", async () => {
      const task = await seedTask({ taskType: "batch_embedding" });

      // Do not register a handler for "batch_embedding"
      taskQueueService.startWorker();

      await vi.advanceTimersByTimeAsync(1000);

      const updated = await getTask(task.id);
      expect(updated?.lastError).toBe(
        "No handler registered for task type: batch_embedding",
      );
      expect(updated?.status).not.toBe("completed");
    });
  });

  describe("task completion", () => {
    test("completes task when handler succeeds", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      const task = await seedTask();

      taskQueueService.registerHandler("connector_sync", handler);
      taskQueueService.startWorker();

      await vi.advanceTimersByTimeAsync(1000);

      expect((await getTask(task.id))?.status).toBe("completed");
    });
  });

  describe("task failure", () => {
    test("fails task when handler throws an error", async () => {
      const handler = vi
        .fn()
        .mockRejectedValue(new Error("something went wrong"));
      const task = await seedTask({ attempt: 2, maxAttempts: 5 });

      taskQueueService.registerHandler("connector_sync", handler);
      taskQueueService.startWorker();

      await vi.advanceTimersByTimeAsync(1000);

      const updated = await getTask(task.id);
      expect(updated?.lastError).toBe("something went wrong");
      // attempt (2) < maxAttempts (5) → retried, not completed
      expect(updated?.status).toBe("pending");
    });
  });

  describe("worker lifecycle", () => {
    test("startWorker polls repeatedly", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      taskQueueService.registerHandler("connector_sync", handler);

      const first = await seedTask();
      taskQueueService.startWorker();
      await vi.advanceTimersByTimeAsync(1000);
      expect((await getTask(first.id))?.status).toBe("completed");

      // A second task enqueued later is picked up on a subsequent poll,
      // proving the interval keeps firing.
      const second = await seedTask();
      await vi.advanceTimersByTimeAsync(1000);
      expect((await getTask(second.id))?.status).toBe("completed");
    });

    test("stopWorker stops polling", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      taskQueueService.registerHandler("connector_sync", handler);

      const first = await seedTask();
      taskQueueService.startWorker();
      await vi.advanceTimersByTimeAsync(1000);
      expect((await getTask(first.id))?.status).toBe("completed");

      await taskQueueService.stopWorker();

      // A task enqueued after stop is never processed.
      const second = await seedTask();
      await vi.advanceTimersByTimeAsync(5000);
      expect((await getTask(second.id))?.status).toBe("pending");
    });

    test("stopWorker is safe to call when worker is not started", async () => {
      await expect(taskQueueService.stopWorker()).resolves.toBeUndefined();
    });

    test("stopWorker resolves immediately when no in-flight tasks", async () => {
      taskQueueService.startWorker();
      await vi.advanceTimersByTimeAsync(1000);

      await expect(taskQueueService.stopWorker()).resolves.toBeUndefined();
    });

    test("stopWorker waits for in-flight tasks to drain", async () => {
      let resolveHandler!: () => void;
      const handlerPromise = new Promise<void>((resolve) => {
        resolveHandler = resolve;
      });
      const handler = vi.fn().mockReturnValue(handlerPromise);
      const task = await seedTask();

      taskQueueService.registerHandler("connector_sync", handler);
      taskQueueService.startWorker();

      // Trigger poll to pick up the task
      await vi.advanceTimersByTimeAsync(1000);
      expect(handler).toHaveBeenCalled();

      // Start stopping — should not resolve until the handler finishes
      const stopPromise = taskQueueService.stopWorker();
      resolveHandler();
      await stopPromise;

      // Drained normally → task completed, not released back to pending.
      expect((await getTask(task.id))?.status).toBe("completed");
    });

    test("stopWorker releases tasks back to pending when drain times out", async () => {
      const handler = vi.fn().mockReturnValue(new Promise(() => {})); // never resolves
      const task = await seedTask();

      taskQueueService.registerHandler("connector_sync", handler);
      taskQueueService.startWorker();

      // Trigger poll to pick up the task
      await vi.advanceTimersByTimeAsync(1000);
      expect(handler).toHaveBeenCalled();

      // Start stopping and advance past the timeout (5s configured in mock)
      // plus the window handlers get to stop after the abort.
      const stopPromise = taskQueueService.stopWorker();
      await vi.advanceTimersByTimeAsync(10_000);
      await stopPromise;

      // The in-flight task was released back to the queue.
      expect((await getTask(task.id))?.status).toBe("pending");
    });

    test("stopWorker aborts the shutdown signal at its deadline so a handler can stop and be re-queued", async () => {
      const handler = vi.fn(
        (
          _payload: Record<string, unknown>,
          context: { shutdownSignal?: AbortSignal },
        ) =>
          new Promise<void>((_resolve, reject) => {
            context.shutdownSignal?.addEventListener("abort", () =>
              reject(new TaskInterruptedByShutdownError()),
            );
          }),
      );
      const task = await seedTask();

      taskQueueService.registerHandler("connector_sync", handler);
      taskQueueService.startWorker();

      await vi.advanceTimersByTimeAsync(1000);
      expect(handler).toHaveBeenCalled();

      const stopPromise = taskQueueService.stopWorker();
      // Only the drain timeout: the handler stops on abort, so the settle
      // window never has to run out.
      await vi.advanceTimersByTimeAsync(5000);
      await stopPromise;

      const updated = await getTask(task.id);
      expect(updated?.status).toBe("pending");
      // The interrupted attempt is not counted against max attempts.
      expect(updated?.attempt).toBe(0);
      expect(updated?.lastError).toBeNull();
    });

    test("re-queues a task whose handler reports a shutdown interruption without spending an attempt", async () => {
      const handler = vi
        .fn()
        .mockRejectedValue(new TaskInterruptedByShutdownError());
      const task = await seedTask({ maxAttempts: 1 });

      taskQueueService.registerHandler("connector_sync", handler);
      taskQueueService.startWorker();

      await vi.advanceTimersByTimeAsync(1000);
      await taskQueueService.stopWorker();

      const updated = await getTask(task.id);
      expect(updated?.status).toBe("pending");
      expect(updated?.attempt).toBe(0);
    });
  });

  describe("poll", () => {
    test("resets stuck tasks before dequeuing", async () => {
      // A processing task whose worker never heartbeated (heartbeat_at NULL
      // falls back to started_at, hours past the timeout).
      const stuck = await seedTask({
        status: "processing",
        startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      });

      taskQueueService.startWorker();
      await vi.advanceTimersByTimeAsync(1000);

      // resetStuckTasks (heartbeat timeout) recovered it back to pending.
      expect((await getTask(stuck.id))?.status).toBe("pending");
    });

    test("renews in-flight heartbeats each tick so a long task never looks stuck", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      taskQueueService.registerHandler(
        "connector_sync",
        vi.fn().mockReturnValue(gate),
      );
      const task = await seedTask();

      taskQueueService.startWorker();
      await vi.advanceTimersByTimeAsync(1000); // dequeued, handler in flight

      // Age the heartbeat past any sweep timeout, as if the row sat untouched.
      await db.execute(sql`
        UPDATE tasks SET heartbeat_at = NOW() - INTERVAL '10 minutes'
        WHERE id = ${task.id}
      `);
      await vi.advanceTimersByTimeAsync(1000); // next tick renews it

      // DB-clock-safe assertion: the renewed task no longer looks stuck.
      expect(await TaskModel.resetStuckTasks(60_000)).toEqual([]);
      expect((await getTask(task.id))?.status).toBe("processing");

      release();
      await vi.advanceTimersByTimeAsync(1000);
      expect((await getTask(task.id))?.status).toBe("completed");
    });

    test("does nothing when no tasks are available", async () => {
      taskQueueService.startWorker();

      await vi.advanceTimersByTimeAsync(1000);

      expect(await countTasks({ status: "completed" })).toBe(0);
    });

    test("dequeues tasks up to maxConcurrent in a single tick", async () => {
      let releaseHandlers!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseHandlers = resolve;
      });
      const handler = vi.fn().mockReturnValue(gate);
      await seedTask();
      await seedTask();
      await seedTask();

      taskQueueService.registerHandler("connector_sync", handler);
      taskQueueService.startWorker();

      await vi.advanceTimersByTimeAsync(1000);

      // One tick fills the worker to its cap (2), leaving the third queued.
      expect(await countTasks({ status: "processing" })).toBe(2);
      expect(await countTasks({ status: "pending" })).toBe(1);

      releaseHandlers();
      await vi.advanceTimersByTimeAsync(2000);
      expect(await countTasks({ status: "completed" })).toBe(3);
    });

    test("resurrects a periodic task whose stuck row is swept to dead", async () => {
      const stuck = await seedTask({
        taskType: "check_due_connectors",
        payload: {},
        periodic: true,
        maxAttempts: 1,
      });
      // Wedge it into processing with an old startedAt and exhausted attempts,
      // as if the process died mid-run.
      await db
        .update(schema.tasksTable)
        .set({
          status: "processing",
          startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
          attempt: 1,
        })
        .where(eq(schema.tasksTable.id, stuck.id));

      taskQueueService.startWorker();
      await vi.advanceTimersByTimeAsync(1000);

      expect((await getTask(stuck.id))?.status).toBe("dead");
      // The periodic chain did not die with it: a fresh pending task exists.
      expect(
        await countTasks({
          taskType: "check_due_connectors",
          status: "pending",
        }),
      ).toBe(1);
    });

    test("throttles the stuck-task sweep to once per 60s", async () => {
      taskQueueService.startWorker();
      // First poll sweeps (nothing stuck yet) and arms the throttle.
      await vi.advanceTimersByTimeAsync(1000);

      const stuck = await seedTask({
        status: "processing",
        startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      });

      // Next tick is inside the throttle window → not swept.
      await vi.advanceTimersByTimeAsync(1000);
      expect((await getTask(stuck.id))?.status).toBe("processing");

      // Once 60s have elapsed the sweep runs again.
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await getTask(stuck.id))?.status).toBe("pending");
    });
  });

  describe("reschedule", () => {
    test("a handler can re-arm its task more times than maxAttempts, then complete on the same row", async () => {
      let calls = 0;
      taskQueueService.registerHandler("connector_sync", async () => {
        calls += 1;
        // DB clock, not the fake one, decides due-ness: re-arm into the past.
        if (calls <= 4) throw new TaskReschedule(new Date(Date.now() - 60_000));
      });
      const task = await seedTask({ maxAttempts: 3 });

      taskQueueService.startWorker();
      for (let tick = 0; tick < 10; tick++) {
        await vi.advanceTimersByTimeAsync(1000);
        if ((await getTask(task.id))?.status === "completed") break;
      }

      expect(calls).toBe(5);
      const row = await getTask(task.id);
      expect(row?.status).toBe("completed");
      expect(row?.attempt).toBe(1);
      expect(row?.lastError).toBeNull();
      expect(await countTasks({ taskType: "connector_sync" })).toBe(1);
    });

    test("re-arms the row as pending at the requested time without spending an attempt", async () => {
      const at = new Date(Date.now() + 60 * 60 * 1000);
      const handler = vi.fn().mockRejectedValue(new TaskReschedule(at));
      taskQueueService.registerHandler("connector_sync", handler);
      const task = await seedTask({ maxAttempts: 1 });

      taskQueueService.startWorker();
      await vi.advanceTimersByTimeAsync(1000);

      const row = await getTask(task.id);
      expect(row?.status).toBe("pending");
      expect(row?.scheduledFor).toEqual(at);
      expect(row?.attempt).toBe(0);
      expect(row?.startedAt).toBeNull();
      expect(row?.lastError).toBeNull();

      // Not due yet, so not picked up again.
      await vi.advanceTimersByTimeAsync(3000);
      expect(handler).toHaveBeenCalledTimes(1);
    });
  });

  describe("claim fencing", () => {
    test.each([
      { outcome: "completes", finish: () => {} },
      {
        outcome: "fails",
        finish: () => {
          throw new Error("late failure");
        },
      },
      {
        outcome: "re-arms",
        finish: () => {
          throw new TaskReschedule(new Date(Date.now() - 60_000));
        },
      },
    ])(
      "a worker that lost its claim and then $outcome leaves the new owner's row untouched",
      async ({ finish }) => {
        const workerA = new TaskQueueService();
        let resume!: () => void;
        const paused = new Promise<void>((resolve) => {
          resume = resolve;
        });
        workerA.registerHandler("connector_sync", async () => {
          await paused;
          finish();
        });
        const task = await seedTask();

        try {
          workerA.startWorker();
          await vi.advanceTimersByTimeAsync(1000);
          expect((await getTask(task.id))?.status).toBe("processing");

          // A stalls past the stuck timeout; the sweep requeues the row and
          // worker B claims it.
          await ageHeartbeat(task.id);
          expect(await TaskModel.resetStuckTasks(60_000)).toHaveLength(1);
          await db.execute(sql`
          UPDATE tasks SET scheduled_for = NOW() - INTERVAL '1 minute'
          WHERE id = ${task.id}
        `);
          const claimedByB = await TaskModel.dequeue(["connector_sync"]);
          expect(claimedByB?.id).toBe(task.id);
          if (!claimedByB) return;

          // A keeps ticking, but its heartbeat renewal must not touch B's lease.
          await ageHeartbeat(task.id);
          const beforeTick = await getTask(task.id);
          await vi.advanceTimersByTimeAsync(1000);
          expect((await getTask(task.id))?.heartbeatAt).toEqual(
            beforeTick?.heartbeatAt,
          );

          await TaskModel.reschedule(
            claimedByB.claim,
            new Date(Date.now() + 60 * 60 * 1000),
          );
          const ownedByB = await getTask(task.id);

          resume();
          await vi.advanceTimersByTimeAsync(1000);

          expect(await getTask(task.id)).toEqual(ownedByB);
        } finally {
          resume();
          await workerA.stopWorker();
        }
      },
    );
  });

  describe("seedPeriodicTasks", () => {
    test("seeds periodic tasks when none exist", async () => {
      await taskQueueService.seedPeriodicTasks();

      const rows = await db
        .select()
        .from(schema.tasksTable)
        .where(eq(schema.tasksTable.taskType, "check_due_connectors"));
      expect(rows).toHaveLength(1);
      expect(rows[0].periodic).toBe(true);
      expect(rows[0].maxAttempts).toBe(1);
      expect(rows[0].payload).toEqual({});
    });

    test("skips seeding when periodic task already exists", async () => {
      await seedTask({
        taskType: "check_due_connectors",
        payload: {},
        periodic: true,
        maxAttempts: 1,
        status: "pending",
      });

      await taskQueueService.seedPeriodicTasks();

      // Not duplicated for the already-present type.
      expect(await countTasks({ taskType: "check_due_connectors" })).toBe(1);
    });

    test("catches unique constraint violation during seeding", async () => {
      const uniqueError = Object.assign(new Error("unique violation"), {
        code: "23505",
      });
      vi.spyOn(TaskModel, "create").mockRejectedValue(uniqueError);

      // Should not throw
      await expect(
        taskQueueService.seedPeriodicTasks(),
      ).resolves.toBeUndefined();
    });
  });

  describe("rescheduleIfPeriodic", () => {
    test("reschedules periodic task after completion", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      const task = await seedTask({
        taskType: "check_due_connectors",
        periodic: true,
        maxAttempts: 1,
        payload: {},
      });

      taskQueueService.registerHandler("check_due_connectors", handler);
      taskQueueService.startWorker();

      await vi.advanceTimersByTimeAsync(1000);

      expect((await getTask(task.id))?.status).toBe("completed");
      // A fresh periodic task was enqueued for the next interval.
      const pending = await countTasks({
        taskType: "check_due_connectors",
        status: "pending",
      });
      expect(pending).toBe(1);
    });

    test("reschedules periodic task after terminal failure (dead)", async () => {
      const handler = vi
        .fn()
        .mockRejectedValue(new Error("periodic task failed"));
      const task = await seedTask({
        taskType: "check_due_connectors",
        periodic: true,
        attempt: 1,
        maxAttempts: 1,
        payload: {},
      });

      taskQueueService.registerHandler("check_due_connectors", handler);
      taskQueueService.startWorker();

      await vi.advanceTimersByTimeAsync(1000);

      // attempt (1) >= maxAttempts (1) → dead, and a replacement was scheduled.
      expect((await getTask(task.id))?.status).toBe("dead");
      expect(
        await countTasks({
          taskType: "check_due_connectors",
          status: "pending",
        }),
      ).toBe(1);
    });

    test("does not reschedule non-periodic tasks", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      const task = await seedTask({
        taskType: "connector_sync",
        payload: { connectorId: "conn-1" },
      });

      taskQueueService.registerHandler("connector_sync", handler);
      taskQueueService.startWorker();

      await vi.advanceTimersByTimeAsync(1000);

      expect((await getTask(task.id))?.status).toBe("completed");
      // No new task was created.
      expect(await countTasks({ status: "pending" })).toBe(0);
    });

    test("catches unique constraint violation during rescheduling", async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      const task = await seedTask({
        taskType: "check_due_connectors",
        periodic: true,
        payload: {},
      });

      taskQueueService.registerHandler("check_due_connectors", handler);
      // Force the reschedule enqueue (TaskModel.create) to hit a unique
      // violation; complete() uses a different method so the task still finishes.
      const uniqueError = Object.assign(new Error("unique violation"), {
        code: "23505",
      });
      vi.spyOn(TaskModel, "create").mockRejectedValue(uniqueError);

      taskQueueService.startWorker();

      // Should not throw
      await vi.advanceTimersByTimeAsync(1000);

      expect((await getTask(task.id))?.status).toBe("completed");
    });
  });
});
