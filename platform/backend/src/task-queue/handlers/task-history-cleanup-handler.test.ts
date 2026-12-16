import { eq, sql } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import db, { schema } from "@/database";
import { TaskModel } from "@/models";
import type { InsertTask } from "@/types";
import { handleTaskHistoryCleanup } from "./task-history-cleanup-handler";

const DAY_MS = 24 * 60 * 60 * 1000;

async function seed(
  overrides: Partial<InsertTask> & { ageDays?: number },
): Promise<string> {
  const { ageDays = 0, ...rest } = overrides;
  const at = new Date(Date.now() - ageDays * DAY_MS);
  const row = await TaskModel.create({
    taskType: "check_due_connectors",
    payload: {},
    status: "completed",
    periodic: true,
    scheduledFor: at,
    startedAt: at,
    completedAt: rest.status === "pending" ? null : at,
    ...rest,
  });
  return row.id;
}

async function exists(id: string): Promise<boolean> {
  const rows = await db
    .select({ id: schema.tasksTable.id })
    .from(schema.tasksTable)
    .where(eq(schema.tasksTable.id, id));
  return rows.length > 0;
}

describe("handleTaskHistoryCleanup", () => {
  test("deletes completed and dead rows past retention, keeps recent ones", async () => {
    const oldCompleted = await seed({ ageDays: 30 });
    const oldDead = await seed({
      ageDays: 29,
      status: "dead",
      lastError: "boom",
    });
    const recentCompleted = await seed({ ageDays: 1 });
    const recentDead = await seed({
      ageDays: 1,
      status: "dead",
      lastError: "boom",
    });

    await handleTaskHistoryCleanup();

    expect(await exists(oldCompleted)).toBe(false);
    expect(await exists(oldDead)).toBe(false);
    expect(await exists(recentCompleted)).toBe(true);
    expect(await exists(recentDead)).toBe(true);
  });

  test("never deletes queued or running work, however old", async () => {
    const pending = await seed({
      ageDays: 60,
      status: "pending",
      taskType: "connector_sync",
      periodic: false,
    });
    const processing = await seed({
      ageDays: 60,
      status: "processing",
      taskType: "connector_sync",
      periodic: false,
      completedAt: null,
    });

    await handleTaskHistoryCleanup();

    expect(await exists(pending)).toBe(true);
    expect(await exists(processing)).toBe(true);
  });

  test("keeps what the periodic task status reads, even past retention", async () => {
    // Last success 40 days ago, a failed attempt after it: both facts must
    // survive, while the older history goes.
    const older = await seed({
      ageDays: 50,
      taskType: "kb_bm25_stats_refresh",
    });
    const lastSuccess = await seed({
      ageDays: 40,
      taskType: "kb_bm25_stats_refresh",
    });
    const lastAttempt = await seed({
      ageDays: 35,
      taskType: "kb_bm25_stats_refresh",
      status: "dead",
      lastError: "statistics rebuild failed",
    });
    const before = await TaskModel.getPeriodicTaskStatus(
      "kb_bm25_stats_refresh",
    );

    await handleTaskHistoryCleanup();

    expect(await exists(older)).toBe(false);
    expect(await exists(lastSuccess)).toBe(true);
    expect(await exists(lastAttempt)).toBe(true);
    expect(
      await TaskModel.getPeriodicTaskStatus("kb_bm25_stats_refresh"),
    ).toEqual(before);
    expect(before.lastAttemptError).toBe("statistics rebuild failed");
    expect(before.lastSucceededAt).not.toBeNull();
  });

  test("keeps completed policy validations, which mark the validation as done", async () => {
    const payload = { organizationId: "org-1", key: "k" };
    const marker = await seed({
      ageDays: 30,
      taskType: "openappa_policy_validation",
      periodic: false,
      payload: { ...payload, validationCompleted: true },
    });
    const plain = await seed({
      ageDays: 31,
      taskType: "openappa_policy_validation",
      periodic: false,
      payload,
    });

    await handleTaskHistoryCleanup();

    expect(await exists(marker)).toBe(true);
    expect(await exists(plain)).toBe(false);
  });

  test("works through a backlog larger than one batch", async () => {
    await db.execute(sql`
      INSERT INTO tasks (task_type, payload, status, periodic, scheduled_for, started_at, completed_at)
      SELECT 'headless_sandbox_cleanup', '{}'::jsonb, 'completed', true, ts, ts, ts
      FROM (SELECT NOW() - INTERVAL '30 days' - g * INTERVAL '1 second' AS ts
            FROM generate_series(1, 12000) g) s
    `);

    await handleTaskHistoryCleanup();

    const left = await db
      .select({ id: schema.tasksTable.id })
      .from(schema.tasksTable)
      .where(eq(schema.tasksTable.taskType, "headless_sandbox_cleanup"));
    // The latest finished row of the type stays for its status.
    expect(left).toHaveLength(1);
  });
});
