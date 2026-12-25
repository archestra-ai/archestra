import A2AContextModel from "@/models/a2a/context";
import A2ATaskModel from "@/models/a2a/task";
import AgentRunModel from "@/models/agent-run";
import ScheduleTriggerRunModel from "@/models/schedule-trigger-run";
import { describe, expect, test } from "@/test";

describe("ScheduleTriggerRunModel.findByRuntimeWorkload", () => {
  test("finds the scheduled run from any turn of its runtime session", async ({
    makeOrganization,
    makeInternalAgent,
    makeScheduleTrigger,
    makeScheduleTriggerRun,
  }) => {
    const organization = await makeOrganization();
    const agent = await makeInternalAgent({ organizationId: organization.id });
    const trigger = await makeScheduleTrigger({
      organizationId: organization.id,
      agentId: agent.id,
    });
    const run = await makeScheduleTriggerRun(trigger.id);
    const context = await A2AContextModel.create({
      actorKind: "system",
      actorId: "schedule-test",
    });
    const workloadName = `scheduled-${run.id}`;
    const startTurn = async () => {
      const task = await A2ATaskModel.create({
        contextId: context.id,
        agentId: agent.id,
        state: "TASK_STATE_COMPLETED",
      });
      await AgentRunModel.create({
        organizationId: organization.id,
        taskId: task.id,
        agentId: agent.id,
        actorKind: "system",
        actorId: "schedule-test",
        workloadName,
        backend: "kubernetes",
        runtimeScope: "test",
      });
      return task.id;
    };
    const firstTask = await startTurn();
    // A resumed session's later turn shares the workload, not the task.
    await startTurn();
    await ScheduleTriggerRunModel.setRuntimeTaskId({
      runId: run.id,
      taskId: firstTask,
    });

    await expect(
      ScheduleTriggerRunModel.findByRuntimeWorkload({
        organizationId: organization.id,
        agentId: agent.id,
        workloadName,
      }),
    ).resolves.toEqual({ id: run.id, triggerId: trigger.id });
    await expect(
      ScheduleTriggerRunModel.findByRuntimeWorkload({
        organizationId: organization.id,
        agentId: agent.id,
        workloadName: "another-session",
      }),
    ).resolves.toBeNull();
    const otherAgent = await makeInternalAgent({
      organizationId: organization.id,
    });
    await expect(
      ScheduleTriggerRunModel.findByRuntimeWorkload({
        organizationId: organization.id,
        agentId: otherAgent.id,
        workloadName,
      }),
    ).resolves.toBeNull();
    const otherOrganization = await makeOrganization();
    await expect(
      ScheduleTriggerRunModel.findByRuntimeWorkload({
        organizationId: otherOrganization.id,
        agentId: agent.id,
        workloadName,
      }),
    ).resolves.toBeNull();
  });
});
