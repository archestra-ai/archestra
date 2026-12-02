import { eq } from "drizzle-orm";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import db, { schema } from "@/database";
import { ScheduleTriggerModel } from "@/models";
import { describe, expect, test } from "@/test";
import { projectService } from "./project";
import {
  createScheduleTrigger,
  createScheduleTriggerWithProject,
  SERVICE_ACCOUNT_SCHEDULE_NEEDS_RUNTIME,
  updateScheduleTrigger,
} from "./schedule-trigger-management";

const runtime = {
  image: "example.test/worker:1",
  command: ["worker"],
  inferenceProtocol: "openai_responses" as const,
  backend: "kubernetes" as const,
  steerMode: "pipe" as const,
  privileged: false,
  environment: null,
  credentials: null,
  ttlHours: null,
  idleTimeoutMinutes: null,
};

const schedule = {
  name: "Nightly sweep",
  messageTemplate: "Run the sweep.",
  cronExpression: "0 3 * * *",
  timezone: "UTC",
  enabled: true,
};

describe("projects and schedules owned by a service account", () => {
  test("a service account creates a project it owns and can read back", async ({
    makeOrganization,
    makeServiceAccount,
  }) => {
    const org = await makeOrganization();
    const account = await makeServiceAccount(org.id, { role: "admin" });
    const userId = serviceAccountUserId(account.id);

    const project = await projectService.create({
      organizationId: org.id,
      userId,
      name: "Automation",
      description: null,
    });

    expect(project.userId).toBe(userId);
    const [row] = await db
      .select()
      .from(schema.projectsTable)
      .where(eq(schema.projectsTable.id, project.id));
    expect(row).toMatchObject({
      ownerUserId: null,
      ownerServiceAccountId: account.id,
    });
    const read = await projectService.get({
      id: project.id,
      organizationId: org.id,
      userId,
    });
    expect(read.id).toBe(project.id);
    // The name is unique per owner, whoever the owner is.
    await expect(
      projectService.create({
        organizationId: org.id,
        userId,
        name: "Automation",
        description: null,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  test("its schedule runs as the account, and only on an agent with an Agent Runtime", async ({
    makeOrganization,
    makeServiceAccount,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const account = await makeServiceAccount(org.id, { role: "admin" });
    const userId = serviceAccountUserId(account.id);
    const project = await projectService.create({
      organizationId: org.id,
      userId,
      name: "Automation",
      description: null,
    });
    const chatAgent = await makeInternalAgent({ organizationId: org.id });
    const runtimeAgent = await makeInternalAgent({
      organizationId: org.id,
      runtime,
    });

    await expect(
      createScheduleTrigger({
        organizationId: org.id,
        userId,
        body: { ...schedule, projectId: project.id, agentId: chatAgent.id },
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: SERVICE_ACCOUNT_SCHEDULE_NEEDS_RUNTIME,
    });

    const trigger = await createScheduleTrigger({
      organizationId: org.id,
      userId,
      body: { ...schedule, projectId: project.id, agentId: runtimeAgent.id },
    });
    expect(trigger.actorUserId).toBe(userId);
    const [row] = await db
      .select()
      .from(schema.scheduleTriggersTable)
      .where(eq(schema.scheduleTriggersTable.id, trigger.id));
    expect(row).toMatchObject({
      actingUserId: null,
      actingServiceAccountId: account.id,
    });

    // Moving it to an agent without a runtime is refused the same way.
    await expect(
      updateScheduleTrigger({
        id: trigger.id,
        organizationId: org.id,
        userId,
        body: { agentId: chatAgent.id },
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: SERVICE_ACCOUNT_SCHEDULE_NEEDS_RUNTIME,
    });
    expect((await ScheduleTriggerModel.findById(trigger.id))?.agentId).toBe(
      runtimeAgent.id,
    );
  });

  test("a schedule made without a project gets a project the account owns", async ({
    makeOrganization,
    makeServiceAccount,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const account = await makeServiceAccount(org.id, { role: "admin" });
    const userId = serviceAccountUserId(account.id);
    const agent = await makeInternalAgent({ organizationId: org.id, runtime });

    const { trigger, created } = await createScheduleTriggerWithProject({
      organizationId: org.id,
      userId,
      body: { ...schedule, agentId: agent.id },
    });

    expect(created).toBe(true);
    expect(trigger.actorUserId).toBe(userId);
    const project = await projectService.get({
      id: trigger.projectId as string,
      organizationId: org.id,
      userId,
    });
    expect(project).toMatchObject({
      name: schedule.name,
      viewerRole: "owner",
    });
    // The same request again reuses it: an apply that is retried makes no twin.
    const again = await createScheduleTriggerWithProject({
      organizationId: org.id,
      userId,
      body: { ...schedule, agentId: agent.id },
    });
    expect(again).toMatchObject({
      created: false,
      trigger: { id: trigger.id },
    });
  });

  test("deleting the account removes its projects and schedules", async ({
    makeOrganization,
    makeServiceAccount,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const account = await makeServiceAccount(org.id, { role: "admin" });
    const userId = serviceAccountUserId(account.id);
    const project = await projectService.create({
      organizationId: org.id,
      userId,
      name: "Automation",
      description: null,
    });
    const agent = await makeInternalAgent({ organizationId: org.id, runtime });
    const trigger = await createScheduleTrigger({
      organizationId: org.id,
      userId,
      body: { ...schedule, projectId: project.id, agentId: agent.id },
    });

    await db
      .delete(schema.serviceAccountsTable)
      .where(eq(schema.serviceAccountsTable.id, account.id));

    expect(await ScheduleTriggerModel.findById(trigger.id)).toBeNull();
    expect(
      await db
        .select({ id: schema.projectsTable.id })
        .from(schema.projectsTable)
        .where(eq(schema.projectsTable.id, project.id)),
    ).toEqual([]);
  });
});
