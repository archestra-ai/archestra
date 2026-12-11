import { describe, expect, test } from "@/test";
import AgentModel from "./agent";
import ScheduleTriggerModel from "./schedule-trigger";
import ScheduleTriggerRunModel from "./schedule-trigger-run";

describe("ScheduleTriggerModel.findDueTriggers", () => {
  test("returns trigger when lastExecutedAt is in the past", async ({
    makeScheduleTrigger,
  }) => {
    const trigger = await makeScheduleTrigger({
      cronExpression: "* * * * *",
      enabled: true,
    });
    await ScheduleTriggerModel.markExecuted(
      trigger.id,
      new Date(Date.now() - 120_000),
    );

    const due = await ScheduleTriggerModel.findDueTriggers(new Date());

    expect(due.map((t) => t.id)).toContain(trigger.id);
  });

  test("does not return trigger when lastExecutedAt is recent", async ({
    makeScheduleTrigger,
  }) => {
    const trigger = await makeScheduleTrigger({
      cronExpression: "0 0 1 1 *", // once a year
      enabled: true,
    });
    await ScheduleTriggerModel.markExecuted(trigger.id, new Date());

    const due = await ScheduleTriggerModel.findDueTriggers(new Date());

    expect(due.map((t) => t.id)).not.toContain(trigger.id);
  });

  test("returns never-executed trigger when createdAt is old enough", async ({
    makeScheduleTrigger,
  }) => {
    // Trigger created with "* * * * *" cron and no lastExecutedAt —
    // its createdAt is "now" but the cron fires every minute,
    // so it should be due when checked 2 minutes later
    const trigger = await makeScheduleTrigger({
      cronExpression: "* * * * *",
      enabled: true,
    });

    const future = new Date(Date.now() + 120_000);
    const due = await ScheduleTriggerModel.findDueTriggers(future);

    expect(due.map((t) => t.id)).toContain(trigger.id);
  });

  test("does not return disabled triggers", async ({ makeScheduleTrigger }) => {
    const trigger = await makeScheduleTrigger({
      cronExpression: "* * * * *",
      enabled: false,
    });
    await ScheduleTriggerModel.markExecuted(
      trigger.id,
      new Date(Date.now() - 120_000),
    );

    const due = await ScheduleTriggerModel.findDueTriggers(new Date());

    expect(due.map((t) => t.id)).not.toContain(trigger.id);
  });

  test("resuming a paused trigger does not fire a catch-up run for the paused time", async ({
    makeScheduleTrigger,
  }) => {
    const longAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const paused = await makeScheduleTrigger({
      cronExpression: "0 * * * *",
      enabled: false,
    });
    await ScheduleTriggerModel.markExecuted(paused.id, longAgo);
    const active = await makeScheduleTrigger({
      cronExpression: "0 * * * *",
      enabled: true,
    });
    await ScheduleTriggerModel.markExecuted(active.id, longAgo);

    const resumed = await ScheduleTriggerModel.update(paused.id, {
      enabled: true,
    });
    // An edit that re-sends enabled on an active trigger keeps its anchor.
    const edited = await ScheduleTriggerModel.update(active.id, {
      enabled: true,
    });

    expect(resumed?.lastExecutedAt?.getTime()).toBeGreaterThan(
      longAgo.getTime(),
    );
    expect(edited?.lastExecutedAt?.getTime()).toBe(longAgo.getTime());
    const due = (await ScheduleTriggerModel.findDueTriggers(new Date())).map(
      (t) => t.id,
    );
    expect(due).not.toContain(paused.id);
    expect(due).toContain(active.id);

    // At its next slot the resumed trigger is due again, and the scheduler can
    // still claim the tick against the anchor that resuming wrote.
    const nextSlot = new Date(Date.now() + 61 * 60 * 1000);
    const later = await ScheduleTriggerModel.findDueTriggers(nextSlot);
    const resumedDue = later.find((t) => t.id === paused.id);
    expect(resumedDue).toBeDefined();
    if (!resumedDue) return;
    const run = await ScheduleTriggerRunModel.recordDueRun({
      trigger: resumedDue,
      now: nextSlot,
    });
    expect(run?.runKind).toBe("due");
  });

  test("does not return triggers whose agent was soft-deleted", async ({
    makeScheduleTrigger,
  }) => {
    const trigger = await makeScheduleTrigger({
      cronExpression: "* * * * *",
      enabled: true,
    });
    await ScheduleTriggerModel.markExecuted(
      trigger.id,
      new Date(Date.now() - 120_000),
    );
    await AgentModel.delete(trigger.agentId);

    const due = await ScheduleTriggerModel.findDueTriggers(new Date());

    expect(due.map((t) => t.id)).not.toContain(trigger.id);
  });

  test("list and count exclude triggers whose agent was soft-deleted", async ({
    makeScheduleTrigger,
  }) => {
    const activeTrigger = await makeScheduleTrigger({ enabled: true });
    const deletedAgentTrigger = await makeScheduleTrigger({
      organizationId: activeTrigger.organizationId,
      enabled: true,
    });
    await AgentModel.delete(deletedAgentTrigger.agentId);

    const [list, count] = await Promise.all([
      ScheduleTriggerModel.listByOrganization({
        organizationId: activeTrigger.organizationId,
      }),
      ScheduleTriggerModel.countByOrganization({
        organizationId: activeTrigger.organizationId,
      }),
    ]);

    expect(list.map((t) => t.id)).toContain(activeTrigger.id);
    expect(list.map((t) => t.id)).not.toContain(deletedAgentTrigger.id);
    expect(count).toBe(list.length);
  });

  test("skips triggers with invalid cron expressions without crashing", async ({
    makeOrganization,
    makeUser,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const agent = await makeInternalAgent({ organizationId: org.id });

    // Insert directly to bypass validation
    const { schema } = await import("@/database");
    const { default: db } = await import("@/database");
    await db.insert(schema.scheduleTriggersTable).values({
      organizationId: org.id,
      name: "Bad Cron Trigger",
      agentId: agent.id,
      messageTemplate: "test",
      cronExpression: "INVALID",
      timezone: "UTC",
      enabled: true,
      actingUserId: user.id,
    });

    // Should not throw
    const due = await ScheduleTriggerModel.findDueTriggers(new Date());
    expect(due.every((t) => t.cronExpression !== "INVALID")).toBe(true);
  });
});

describe("ScheduleTriggerModel agent summary", () => {
  test("says whether the agent runs in an Agent Runtime", async ({
    makeScheduleTrigger,
  }) => {
    const trigger = await makeScheduleTrigger();
    expect(
      (await ScheduleTriggerModel.findById(trigger.id))?.agent?.usesRuntime,
    ).toBe(false);

    const { default: db, schema } = await import("@/database");
    const { eq } = await import("drizzle-orm");
    await db
      .update(schema.agentsTable)
      .set({
        runtime: {
          image: "example.com/coding-agent:latest",
        } as typeof schema.agentsTable.$inferInsert.runtime,
      })
      .where(eq(schema.agentsTable.id, trigger.agentId));

    expect(
      (await ScheduleTriggerModel.findById(trigger.id))?.agent?.usesRuntime,
    ).toBe(true);
  });
});
