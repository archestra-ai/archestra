import {
  getArchestraToolFullName,
  PROJECT_INSTRUCTIONS_MAX_LENGTH,
} from "@archestra/shared";
import { vi } from "vitest";
import config from "@/config";
import {
  ConversationModel,
  MemberModel,
  MessageModel,
  ScheduleTriggerRunModel,
  TaskModel,
} from "@/models";
import AuditLogModel from "@/models/audit-log";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ScheduleTriggerModel from "@/models/schedule-trigger";
import { projectService } from "@/services/project";
import { fileStore } from "@/skills-sandbox/file-store";
import { beforeEach, describe, expect, test } from "@/test";
import type { Agent } from "@/types";
import { drainBackgroundWork } from "@/utils/background-work";
import { type ArchestraContext, executeArchestraTool } from ".";
import { filterToolNamesByPermission } from "./rbac";

const LIST_TRIGGERS = getArchestraToolFullName("list_schedule_triggers");
const GET_TRIGGER = getArchestraToolFullName("get_schedule_trigger");
const LIST_RUNS = getArchestraToolFullName("list_schedule_trigger_runs");
const GET_RUN = getArchestraToolFullName("get_schedule_trigger_run");
const GET_RUN_TRANSCRIPT = getArchestraToolFullName(
  "get_schedule_trigger_run_transcript",
);
const DISABLE_TRIGGER = getArchestraToolFullName("disable_schedule_trigger");
const ENABLE_TRIGGER = getArchestraToolFullName("enable_schedule_trigger");
const RUN_NOW = getArchestraToolFullName("run_schedule_trigger_now");

const textOf = (result: { content: unknown[] }) =>
  (result.content[0] as { text: string }).text;

describe("schedule trigger MCP tools", () => {
  let agent: Agent;
  let userId: string;
  let organizationId: string;
  let context: ArchestraContext;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "member" });
    organizationId = org.id;
    userId = user.id;
    agent = await makeAgent({ organizationId, agentType: "agent" });
    context = {
      agent: { id: agent.id, name: agent.name },
      userId,
      organizationId,
    };
  });

  async function createProjectSchedule(
    overrides: Record<string, unknown> = {},
  ) {
    const project = await projectService.create({
      organizationId,
      userId,
      name: `Weekly reports ${crypto.randomUUID()}`,
      description: null,
    });
    return executeArchestraTool(
      getArchestraToolFullName("create_schedule_trigger"),
      {
        project_id: project.id,
        agent_id: agent.id,
        name: "Weekly report",
        cron_expression: "0 9 * * 1",
        timezone: "America/Toronto",
        message_template: "Summarize the project.",
        ...overrides,
      },
      context,
    );
  }

  test("schedules the current agent from a headless chat in a new private project with instructions", async ({
    makeUser,
    makeMember,
  }) => {
    const result = await executeArchestraTool(
      getArchestraToolFullName("create_schedule_trigger"),
      {
        name: "Weekly report",
        cron_expression: "0 9 * * 1",
        timezone: "America/Toronto",
        message_template: "Summarize new activity and save a report.",
      },
      {
        ...context,
        chatOpsBindingId: "chatops-binding",
        chatOpsThreadId: "thread",
      },
    );
    expect(result.isError, textOf(result)).toBe(false);
    expect(result.structuredContent).toMatchObject({
      agent_id: agent.id,
      actor_user_id: userId,
      enabled: true,
    });
    const projectId = result.structuredContent?.project_id as string;
    const project = await projectService.get({
      id: projectId,
      userId,
      organizationId,
    });
    expect(project).toMatchObject({
      name: "Weekly report",
      defaultAgent: { id: agent.id },
      visibility: null,
    });
    const other = await makeUser();
    await makeMember(other.id, organizationId, { role: "member" });
    await expect(
      projectService.get({ id: projectId, userId: other.id, organizationId }),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(
      await projectService.getInstructions({
        id: projectId,
        userId,
        organizationId,
      }),
    ).toEqual({
      content: "Summarize new activity and save a report.",
    });
    await drainBackgroundWork();
    const { data } = await AuditLogModel.findPaginated({
      organizationId,
      resourceType: "scheduleTrigger",
      limit: 10,
      offset: 0,
    });
    expect(data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "scheduleTrigger.created",
          outcome: "success",
          resourceId: result.structuredContent?.id,
          after: expect.objectContaining({ projectId, agentId: agent.id }),
        }),
      ]),
    );
  });

  test("identical retries reuse the schedule and record creation only once", async () => {
    const args = {
      name: "Weekly report",
      cron_expression: "0 9 * * 1",
      timezone: "UTC",
      message_template: "Report.",
    };
    const first = await executeArchestraTool(
      getArchestraToolFullName("create_schedule_trigger"),
      args,
      context,
    );
    const retry = await executeArchestraTool(
      getArchestraToolFullName("create_schedule_trigger"),
      args,
      context,
    );
    expect(first.isError, textOf(first)).toBe(false);
    expect(retry.isError, textOf(retry)).toBe(false);
    expect(first.structuredContent).toMatchObject({ created: true });
    expect(retry.structuredContent).toMatchObject({
      id: first.structuredContent?.id,
      project_id: first.structuredContent?.project_id,
      created: false,
    });
    expect(
      (await projectService.list({ organizationId, userId })).data,
    ).toHaveLength(1);
    expect(
      await ScheduleTriggerModel.listByOrganization({ organizationId }),
    ).toHaveLength(1);
    await drainBackgroundWork();
    const { data } = await AuditLogModel.findPaginated({
      organizationId,
      resourceType: "scheduleTrigger",
      limit: 10,
      offset: 0,
    });
    expect(
      data.filter((entry) => entry.action === "scheduleTrigger.created"),
    ).toHaveLength(1);
  });

  test("concurrent retries cannot create duplicate scheduled projects", async () => {
    const args = {
      name: "Weekly report",
      cron_expression: "0 9 * * 1",
      timezone: "UTC",
      message_template: "Report.",
    };
    const results = await Promise.all(
      [1, 2].map(() =>
        executeArchestraTool(
          getArchestraToolFullName("create_schedule_trigger"),
          args,
          context,
        ),
      ),
    );
    expect(results.some((result) => result.isError === false)).toBe(true);
    const retry = await executeArchestraTool(
      getArchestraToolFullName("create_schedule_trigger"),
      args,
      context,
    );
    expect(retry.isError, textOf(retry)).toBe(false);
    expect(retry.structuredContent).toMatchObject({ created: false });
    expect(
      (await projectService.list({ organizationId, userId })).data,
    ).toHaveLength(1);
    expect(
      await ScheduleTriggerModel.listByOrganization({ organizationId }),
    ).toHaveLength(1);
  });

  test("uses the explicitly selected agent without moving the current chat", async ({
    makeAgent,
    makeConversation,
  }) => {
    const selected = await makeAgent({ organizationId, agentType: "agent" });
    const conversation = await makeConversation(agent.id, {
      organizationId,
      userId,
    });
    const result = await executeArchestraTool(
      getArchestraToolFullName("create_schedule_trigger"),
      {
        name: "Selected agent report",
        agent_id: selected.id,
        cron_expression: "0 9 * * 1",
        timezone: "UTC",
        message_template: "Report.",
        enabled: false,
      },
      { ...context, conversationId: conversation.id },
    );
    expect(result.isError, textOf(result)).toBe(false);
    expect(result.structuredContent).toMatchObject({
      agent_id: selected.id,
      enabled: false,
    });
    const projectId = result.structuredContent?.project_id as string;
    expect(
      await projectService.listConversations({
        id: projectId,
        organizationId,
        userId,
      }),
    ).toEqual([]);
    expect(
      await ConversationModel.getOwnedMeta({
        id: conversation.id,
        organizationId,
        userId,
      }),
    ).toMatchObject({ projectId: null });
  });

  test("uses project:create for schedules in both new and existing projects", async ({
    makeCustomRole,
  }) => {
    const project = await projectService.create({
      organizationId,
      userId,
      name: "Existing project",
      description: null,
      defaultAgentId: agent.id,
    });
    await projectService.setInstructions({
      id: project.id,
      organizationId,
      userId,
      content: "Keep existing instructions.",
    });
    const role = await makeCustomRole(organizationId, {
      permission: { project: ["read"] },
    });
    await MemberModel.updateRole(userId, organizationId, role.role);
    const args = {
      name: "Report",
      cron_expression: "0 9 * * 1",
      timezone: "UTC",
      message_template: "Report.",
    };
    const denied = await executeArchestraTool(
      getArchestraToolFullName("create_schedule_trigger"),
      args,
      context,
    );
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toContain("project:create");
    const deniedExisting = await executeArchestraTool(
      getArchestraToolFullName("create_schedule_trigger"),
      { ...args, project_id: project.id },
      context,
    );
    expect(deniedExisting.isError).toBe(true);
    const creator = await makeCustomRole(organizationId, {
      permission: { project: ["create"] },
    });
    await MemberModel.updateRole(userId, organizationId, creator.role);
    const createdNew = await executeArchestraTool(
      getArchestraToolFullName("create_schedule_trigger"),
      args,
      context,
    );
    expect(createdNew.isError, textOf(createdNew)).toBe(false);
    const created = await executeArchestraTool(
      getArchestraToolFullName("create_schedule_trigger"),
      { ...args, project_id: project.id },
      context,
    );
    expect(created.isError, textOf(created)).toBe(false);
    expect(created.structuredContent).toMatchObject({
      project_id: project.id,
      agent_id: agent.id,
    });
    expect(
      await projectService.getInstructions({
        id: project.id,
        organizationId,
        userId,
      }),
    ).toEqual({ content: "Keep existing instructions." });
    expect(
      (await projectService.list({ organizationId, userId })).data,
    ).toHaveLength(2);
  });

  test("validates a new scheduled project before persisting it", async () => {
    const args = {
      name: "Report",
      cron_expression: "0 9 * * 1",
      timezone: "UTC",
      message_template: "Report.",
    };
    for (const override of [
      { cron_expression: "invalid" },
      { timezone: "Invalid/Zone" },
      { name: "invalid/project" },
      { agent_id: crypto.randomUUID() },
      { message_template: "x".repeat(PROJECT_INSTRUCTIONS_MAX_LENGTH + 1) },
    ]) {
      const result = await executeArchestraTool(
        getArchestraToolFullName("create_schedule_trigger"),
        { ...args, ...override },
        context,
      );
      expect(result.isError).toBe(true);
      expect(
        (await projectService.list({ organizationId, userId })).data,
      ).toEqual([]);
      expect(
        await ScheduleTriggerModel.listByOrganization({ organizationId }),
      ).toEqual([]);
    }
  });

  test("discards a new project if storing its instructions fails, without publishing a schedule", async () => {
    const write = vi
      .spyOn(fileStore, "writeProjectInstructions")
      .mockRejectedValueOnce(new Error("Storage unavailable"));
    try {
      const result = await executeArchestraTool(
        getArchestraToolFullName("create_schedule_trigger"),
        {
          name: "Report",
          cron_expression: "* * * * *",
          timezone: "UTC",
          message_template: "Report.",
        },
        context,
      );
      expect(result.isError).toBe(true);
      expect(
        (await projectService.list({ organizationId, userId })).data,
      ).toEqual([]);
      expect(
        await ScheduleTriggerModel.listByOrganization({ organizationId }),
      ).toEqual([]);
    } finally {
      write.mockRestore();
    }
  });

  test("a conflicting project name leaves the existing project and its instructions intact", async () => {
    const project = await projectService.create({
      organizationId,
      userId,
      name: "Report",
      description: null,
    });
    await projectService.setInstructions({
      id: project.id,
      organizationId,
      userId,
      content: "Original.",
    });
    const result = await executeArchestraTool(
      getArchestraToolFullName("create_schedule_trigger"),
      {
        name: "Report",
        cron_expression: "0 9 * * 1",
        timezone: "UTC",
        message_template: "Replacement.",
      },
      context,
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("already exists");
    expect(
      await projectService.getInstructions({
        id: project.id,
        organizationId,
        userId,
      }),
    ).toEqual({ content: "Original." });
    expect(
      await ScheduleTriggerModel.listByOrganization({ organizationId }),
    ).toEqual([]);
  });

  test("creates, edits, reads and deletes a project schedule with audited changes", async () => {
    const created = await createProjectSchedule({ enabled: false });
    expect(created.isError, textOf(created)).toBe(false);
    const id = created.structuredContent?.id as string;
    expect(await ScheduleTriggerModel.findById(id)).toMatchObject({
      actorUserId: userId,
      enabled: false,
      cronExpression: "0 9 * * 1",
      timezone: "America/Toronto",
    });
    await drainBackgroundWork();
    const updated = await executeArchestraTool(
      getArchestraToolFullName("update_schedule_trigger"),
      {
        schedule_trigger_id: id,
        name: "Daily report",
        cron_expression: "0 10 * * *",
        message_template: "Summarize today's work.",
      },
      context,
    );
    expect(updated.isError, textOf(updated)).toBe(false);
    expect(updated.structuredContent).toMatchObject({
      name: "Daily report",
      enabled: false,
      timezone: "America/Toronto",
    });
    const read = await executeArchestraTool(
      GET_TRIGGER,
      { schedule_trigger_id: id },
      context,
    );
    expect(read.structuredContent).toMatchObject({
      message_template: "Summarize today's work.",
      cron_expression: "0 10 * * *",
    });
    await drainBackgroundWork();
    const deleted = await executeArchestraTool(
      getArchestraToolFullName("delete_schedule_trigger"),
      { schedule_trigger_id: id },
      context,
    );
    expect(deleted.isError, textOf(deleted)).toBe(false);
    expect(await ScheduleTriggerModel.findById(id)).toBeNull();
    await drainBackgroundWork();
    const { data: audit } = await AuditLogModel.findPaginated({
      organizationId,
      resourceType: "scheduleTrigger",
      limit: 20,
      offset: 0,
    });
    expect(audit).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "scheduleTrigger.created",
          resourceId: id,
          before: null,
          after: expect.objectContaining({ enabled: false }),
        }),
        expect.objectContaining({
          action: "scheduleTrigger.updated",
          resourceId: id,
          before: expect.objectContaining({ name: "Weekly report" }),
          after: expect.objectContaining({ name: "Daily report" }),
        }),
        expect.objectContaining({
          action: "scheduleTrigger.deleted",
          resourceId: id,
          before: expect.objectContaining({ name: "Daily report" }),
          after: null,
        }),
      ]),
    );
  });

  test("uses the project's default agent when creation omits agent_id", async () => {
    const project = await projectService.create({
      organizationId,
      userId,
      name: "Pinned agent",
      description: null,
      defaultAgentId: agent.id,
    });
    const result = await executeArchestraTool(
      getArchestraToolFullName("create_schedule_trigger"),
      {
        project_id: project.id,
        name: "Report",
        cron_expression: "0 9 * * *",
        timezone: "UTC",
        message_template: "Report.",
      },
      context,
    );
    expect(result.isError, textOf(result)).toBe(false);
    expect(result.structuredContent).toMatchObject({
      agent_id: agent.id,
      enabled: true,
      actor_user_id: userId,
    });
  });

  test("names an unnamed project schedule after its agent and requires a name for a new project", async () => {
    const named = await createProjectSchedule({ name: undefined });
    expect(named.isError, textOf(named)).toBe(false);
    expect(named.structuredContent).toMatchObject({
      name: `Scheduled ${agent.name} run`,
    });

    const refused = await executeArchestraTool(
      getArchestraToolFullName("create_schedule_trigger"),
      {
        cron_expression: "0 9 * * *",
        timezone: "UTC",
        message_template: "Report.",
      },
      context,
    );
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("name is required");
  });

  test("rejects invalid cron, timezone, and empty updates without persisting changes", async () => {
    for (const override of [
      { cron_expression: "invalid" },
      { timezone: "Invalid/Zone" },
      { message_template: "" },
    ]) {
      const result = await createProjectSchedule(override);
      expect(result.isError).toBe(true);
    }
    expect(
      await ScheduleTriggerModel.listByOrganization({ organizationId }),
    ).toEqual([]);
    const created = await createProjectSchedule();
    const id = created.structuredContent?.id as string;
    for (const changes of [
      {},
      { cron_expression: "invalid" },
      { timezone: "Invalid/Zone" },
      { actor_user_id: "someone-else" },
    ]) {
      const result = await executeArchestraTool(
        getArchestraToolFullName("update_schedule_trigger"),
        { schedule_trigger_id: id, ...changes },
        context,
      );
      expect(result.isError).toBe(true);
    }
    expect(await ScheduleTriggerModel.findById(id)).toMatchObject({
      cronExpression: "0 9 * * 1",
      actorUserId: userId,
    });
  });

  test("rejects inaccessible projects and agents on create and update", async ({
    makeUser,
    makeMember,
    makeAgent,
  }) => {
    const other = await makeUser();
    await makeMember(other.id, organizationId, { role: "member" });
    const privateProject = await projectService.create({
      organizationId,
      userId: other.id,
      name: "Private",
      description: null,
    });
    const privateAgent = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId: other.id,
      access: "personal",
    });
    const created = await createProjectSchedule();
    const id = created.structuredContent?.id as string;
    for (const override of [
      { project_id: privateProject.id },
      { agent_id: privateAgent.id },
    ]) {
      expect((await createProjectSchedule(override)).isError).toBe(true);
      expect(
        (
          await executeArchestraTool(
            getArchestraToolFullName("update_schedule_trigger"),
            { schedule_trigger_id: id, ...override },
            context,
          )
        ).isError,
      ).toBe(true);
    }
  });

  test("project access does not allow editing, deleting or running another actor's schedule", async ({
    makeUser,
    makeMember,
    makeScheduleTrigger,
  }) => {
    const other = await makeUser();
    await makeMember(other.id, organizationId, { role: "member" });
    const project = await projectService.create({
      organizationId,
      userId,
      name: "Shared reports",
      description: null,
    });
    const trigger = await makeScheduleTrigger({
      organizationId,
      actorUserId: other.id,
      agentId: agent.id,
      projectId: project.id,
    });
    for (const name of [
      "update_schedule_trigger",
      "delete_schedule_trigger",
      "run_schedule_trigger_now",
      "enable_schedule_trigger",
      "disable_schedule_trigger",
    ] as const) {
      const result = await executeArchestraTool(
        getArchestraToolFullName(name),
        {
          schedule_trigger_id: trigger.id,
          ...(name === "update_schedule_trigger" ? { name: "Changed" } : {}),
        },
        context,
      );
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("do not have access");
    }
    expect(
      await ScheduleTriggerRunModel.listByTrigger({
        organizationId,
        triggerId: trigger.id,
      }),
    ).toEqual([]);
    expect(await ScheduleTriggerModel.findById(trigger.id)).toMatchObject({
      name: trigger.name,
    });
  });

  test("read-only RBAC denies every mutation including creation", async ({
    makeCustomRole,
  }) => {
    const created = await createProjectSchedule();
    const id = created.structuredContent?.id as string;
    const role = await makeCustomRole(organizationId, {
      permission: { project: ["read"] },
    });
    await MemberModel.updateRole(userId, organizationId, role.role);
    for (const name of [
      "create_schedule_trigger",
      "update_schedule_trigger",
      "delete_schedule_trigger",
      "enable_schedule_trigger",
      "disable_schedule_trigger",
      "run_schedule_trigger_now",
    ] as const) {
      const result = await executeArchestraTool(
        getArchestraToolFullName(name),
        { schedule_trigger_id: id, name: "Changed" },
        context,
      );
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/permission/i);
    }
  });

  test("hides mutations from tool discovery for a read-only role", async ({
    makeCustomRole,
  }) => {
    const role = await makeCustomRole(organizationId, {
      permission: { project: ["read"] },
    });
    await MemberModel.updateRole(userId, organizationId, role.role);
    const readTools = [LIST_TRIGGERS, GET_TRIGGER, LIST_RUNS, GET_RUN];
    const available = await filterToolNamesByPermission(
      [
        ...readTools,
        ENABLE_TRIGGER,
        DISABLE_TRIGGER,
        RUN_NOW,
        getArchestraToolFullName("create_schedule_trigger"),
        getArchestraToolFullName("update_schedule_trigger"),
        getArchestraToolFullName("delete_schedule_trigger"),
      ],
      userId,
      organizationId,
    );
    expect([...available].sort()).toEqual(readTools.sort());
  });

  test("requires a user identity and hides deleted-project schedules from reads and writes", async () => {
    const created = await createProjectSchedule();
    const id = created.structuredContent?.id as string;
    const projectId = created.structuredContent?.project_id as string;
    const anonymous = await executeArchestraTool(
      LIST_TRIGGERS,
      {},
      { ...context, userId: undefined },
    );
    expect(anonymous.isError).toBe(true);
    await projectService.delete({ id: projectId, organizationId, userId });
    for (const name of [
      GET_TRIGGER,
      LIST_RUNS,
      RUN_NOW,
      ENABLE_TRIGGER,
      DISABLE_TRIGGER,
      getArchestraToolFullName("update_schedule_trigger"),
      getArchestraToolFullName("delete_schedule_trigger"),
    ]) {
      const result = await executeArchestraTool(
        name,
        {
          schedule_trigger_id: id,
          ...(name === getArchestraToolFullName("update_schedule_trigger")
            ? { name: "Changed" }
            : {}),
        },
        context,
      );
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("not found");
    }
    const listed = await executeArchestraTool(LIST_TRIGGERS, {}, context);
    expect(listed.structuredContent).toMatchObject({ schedule_triggers: [] });
  });

  test("organization boundaries apply to every mutation", async ({
    makeScheduleTrigger,
  }) => {
    const foreign = await makeScheduleTrigger();
    for (const name of [
      ENABLE_TRIGGER,
      DISABLE_TRIGGER,
      RUN_NOW,
      getArchestraToolFullName("update_schedule_trigger"),
      getArchestraToolFullName("delete_schedule_trigger"),
    ]) {
      const result = await executeArchestraTool(
        name,
        {
          schedule_trigger_id: foreign.id,
          ...(name === getArchestraToolFullName("update_schedule_trigger")
            ? { name: "Changed" }
            : {}),
        },
        context,
      );
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("not found");
    }
    expect(await ScheduleTriggerModel.findById(foreign.id)).toMatchObject({
      name: foreign.name,
    });
  });

  test("pages past 100 schedules without including new rows or other users' schedules", async ({
    makeScheduleTrigger,
    makeUser,
  }) => {
    const expected: string[] = [];
    for (let i = 0; i < 101; i++) {
      expected.push(
        (
          await makeScheduleTrigger({
            organizationId,
            agentId: agent.id,
            actorUserId: userId,
            enabled: true,
          })
        ).id,
      );
    }
    await makeScheduleTrigger({
      organizationId,
      agentId: agent.id,
      actorUserId: userId,
      enabled: false,
    });
    await makeScheduleTrigger({
      organizationId,
      agentId: agent.id,
      actorUserId: (await makeUser()).id,
      enabled: true,
    });
    const first = await executeArchestraTool(
      LIST_TRIGGERS,
      { enabled: true, limit: 100 },
      context,
    );
    expect(first.isError, textOf(first)).toBe(false);
    const page = first.structuredContent as {
      schedule_triggers: { id: string }[];
      pagination: { nextCursor: string; hasNext: boolean };
    };
    expect(page.schedule_triggers).toHaveLength(100);
    expect(textOf(first)).toContain(page.pagination.nextCursor);
    expect(page.pagination).toMatchObject({
      hasNext: true,
      nextCursor: expect.any(String),
    });
    await makeScheduleTrigger({
      organizationId,
      agentId: agent.id,
      actorUserId: userId,
      enabled: true,
    });
    const second = await executeArchestraTool(
      LIST_TRIGGERS,
      { enabled: true, limit: 100, cursor: page.pagination.nextCursor },
      context,
    );
    expect(second.isError, textOf(second)).toBe(false);
    const last = second.structuredContent as {
      schedule_triggers: { id: string }[];
      pagination: unknown;
    };
    expect(last.schedule_triggers).toHaveLength(1);
    expect(last.pagination).toMatchObject({ hasNext: false, nextCursor: null });
    expect(
      [...page.schedule_triggers, ...last.schedule_triggers]
        .map((row) => row.id)
        .sort(),
    ).toEqual(expected.sort());
  });

  test("pages filtered run history past 100 rows and rechecks access on every page", async ({
    makeScheduleTrigger,
    makeScheduleTriggerRun,
    makeUser,
  }) => {
    const trigger = await makeScheduleTrigger({
      organizationId,
      agentId: agent.id,
      actorUserId: userId,
    });
    const expected: string[] = [];
    for (let i = 0; i < 101; i++)
      expected.push((await makeScheduleTriggerRun(trigger.id)).id);
    const completed = await makeScheduleTriggerRun(trigger.id);
    await ScheduleTriggerRunModel.markCompleted({
      runId: completed.id,
      status: "success",
    });
    const first = await executeArchestraTool(
      LIST_RUNS,
      { schedule_trigger_id: trigger.id, status: "running", limit: 100 },
      context,
    );
    expect(first.isError, textOf(first)).toBe(false);
    const page = first.structuredContent as {
      runs: { id: string }[];
      pagination: { nextCursor: string };
    };
    expect(page.runs).toHaveLength(100);
    expect(textOf(first)).toContain(page.pagination.nextCursor);
    const args = {
      schedule_trigger_id: trigger.id,
      status: "running",
      limit: 100,
      cursor: page.pagination.nextCursor,
    };
    await makeScheduleTriggerRun(trigger.id);
    const second = await executeArchestraTool(LIST_RUNS, args, context);
    expect(second.isError, textOf(second)).toBe(false);
    const last = second.structuredContent as {
      runs: { id: string }[];
      pagination: unknown;
    };
    expect(last.runs).toHaveLength(1);
    expect(last.pagination).toMatchObject({ hasNext: false, nextCursor: null });
    expect([...page.runs, ...last.runs].map((row) => row.id).sort()).toEqual(
      expected.sort(),
    );
    const other = await makeScheduleTrigger({
      organizationId,
      agentId: agent.id,
      actorUserId: (await makeUser()).id,
    });
    const denied = await executeArchestraTool(
      LIST_RUNS,
      { ...args, schedule_trigger_id: other.id },
      context,
    );
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toContain("do not have access");
  });

  test("unusable cursors restart at the newest page and invalid page sizes are rejected", async ({
    makeScheduleTrigger,
    makeScheduleTriggerRun,
  }) => {
    const trigger = await makeScheduleTrigger({
      organizationId,
      agentId: agent.id,
      actorUserId: userId,
    });
    const run = await makeScheduleTriggerRun(trigger.id);
    for (const tool of [LIST_TRIGGERS, LIST_RUNS]) {
      const args =
        tool === LIST_RUNS ? { schedule_trigger_id: trigger.id } : {};
      for (const cursor of [
        "broken",
        Buffer.from(
          JSON.stringify({ id: "not-a-uuid", value: new Date().toISOString() }),
        ).toString("base64url"),
        Buffer.from(
          JSON.stringify({ id: trigger.id, value: "not-a-date" }),
        ).toString("base64url"),
      ]) {
        const result = await executeArchestraTool(
          tool,
          { ...args, cursor },
          context,
        );
        expect(result.isError, textOf(result)).toBe(false);
        expect(result.structuredContent).toMatchObject({
          [tool === LIST_RUNS ? "runs" : "schedule_triggers"]: [
            { id: tool === LIST_RUNS ? run.id : trigger.id },
          ],
          pagination: { hasNext: false, nextCursor: null },
        });
      }
      for (const limit of [0, -1, 1.5, 101]) {
        expect(
          (await executeArchestraTool(tool, { ...args, limit }, context))
            .isError,
        ).toBe(true);
      }
    }
  });

  describe("list_schedule_triggers", () => {
    test("lists the caller's own schedules but not another member's", async ({
      makeScheduleTrigger,
      makeUser,
      makeMember,
    }) => {
      const mine = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: userId,
        name: "nightly-dependabot",
      });
      const stranger = await makeUser();
      await makeMember(stranger.id, organizationId, { role: "member" });
      const theirs = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: stranger.id,
      });

      const result = await executeArchestraTool(LIST_TRIGGERS, {}, context);

      expect(result.isError).toBe(false);
      const ids = (
        result.structuredContent as { schedule_triggers: { id: string }[] }
      ).schedule_triggers.map((t) => t.id);
      expect(ids).toContain(mine.id);
      expect(ids).not.toContain(theirs.id);
    });

    test("ignores include_all_users for a caller without org-wide access", async ({
      makeScheduleTrigger,
      makeUser,
      makeMember,
    }) => {
      const stranger = await makeUser();
      await makeMember(stranger.id, organizationId, { role: "member" });
      const theirs = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: stranger.id,
      });

      const result = await executeArchestraTool(
        LIST_TRIGGERS,
        { include_all_users: true },
        context,
      );

      expect(result.isError).toBe(false);
      expect(
        (
          result.structuredContent as { schedule_triggers: { id: string }[] }
        ).schedule_triggers.map((t) => t.id),
      ).not.toContain(theirs.id);
    });

    test("an org admin sweeping with include_all_users sees other members' schedules", async ({
      makeScheduleTrigger,
      makeUser,
      makeMember,
      makeAgent,
    }) => {
      const admin = await makeUser();
      await makeMember(admin.id, organizationId, { role: "admin" });
      const adminAgent = await makeAgent({
        organizationId,
        agentType: "agent",
      });
      const theirs = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: userId,
      });

      const result = await executeArchestraTool(
        LIST_TRIGGERS,
        { include_all_users: true },
        {
          agent: { id: adminAgent.id, name: adminAgent.name },
          userId: admin.id,
          organizationId,
        },
      );

      expect(result.isError).toBe(false);
      expect(
        (
          result.structuredContent as { schedule_triggers: { id: string }[] }
        ).schedule_triggers.map((t) => t.id),
      ).toContain(theirs.id);
    });

    test("reports the audit fields that reveal a silently skipping schedule", async ({
      makeScheduleTrigger,
    }) => {
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: userId,
        name: "dependabot-sweep",
        cronExpression: "0 9 * * *",
        timezone: "Europe/Berlin",
        enabled: true,
      });

      const result = await executeArchestraTool(LIST_TRIGGERS, {}, context);

      const row = (
        result.structuredContent as { schedule_triggers: { id: string }[] }
      ).schedule_triggers.find((t) => t.id === trigger.id);
      expect(row).toMatchObject({
        name: "dependabot-sweep",
        agent_id: agent.id,
        agent_name: agent.name,
        cron_expression: "0 9 * * *",
        timezone: "Europe/Berlin",
        enabled: true,
        last_executed_at: null,
      });
    });

    test("filters by enabled state", async ({ makeScheduleTrigger }) => {
      const on = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: userId,
        enabled: true,
      });
      const off = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: userId,
        enabled: false,
      });

      const result = await executeArchestraTool(
        LIST_TRIGGERS,
        { enabled: false },
        context,
      );

      const ids = (
        result.structuredContent as { schedule_triggers: { id: string }[] }
      ).schedule_triggers.map((t) => t.id);
      expect(ids).toEqual([off.id]);
      expect(ids).not.toContain(on.id);
    });

    test("a project's schedules are visible to a member who can reach the project", async ({
      makeScheduleTrigger,
      makeUser,
      makeMember,
    }) => {
      const owner = await makeUser();
      await makeMember(owner.id, organizationId, { role: "member" });
      const project = await projectService.create({
        organizationId,
        userId,
        name: "shared-automation",
        description: null,
      });
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: owner.id,
        projectId: project.id,
      });

      const result = await executeArchestraTool(
        LIST_TRIGGERS,
        { project_id: project.id },
        context,
      );

      expect(result.isError).toBe(false);
      expect(
        (
          result.structuredContent as { schedule_triggers: { id: string }[] }
        ).schedule_triggers.map((t) => t.id),
      ).toContain(trigger.id);
    });
  });

  describe("get_schedule_trigger", () => {
    test("returns the message template alongside the schedule", async ({
      makeScheduleTrigger,
    }) => {
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: userId,
        messageTemplate: "Check for new advisories",
      });

      const result = await executeArchestraTool(
        GET_TRIGGER,
        { schedule_trigger_id: trigger.id },
        context,
      );

      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        id: trigger.id,
        message_template: "Check for new advisories",
      });
    });

    test("refuses another member's schedule", async ({
      makeScheduleTrigger,
      makeUser,
      makeMember,
    }) => {
      const stranger = await makeUser();
      await makeMember(stranger.id, organizationId, { role: "member" });
      const theirs = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: stranger.id,
      });

      const result = await executeArchestraTool(
        GET_TRIGGER,
        { schedule_trigger_id: theirs.id },
        context,
      );

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("do not have access");
    });

    test("does not leak a schedule from another organization", async ({
      makeScheduleTrigger,
    }) => {
      const foreign = await makeScheduleTrigger({ actorUserId: userId });

      const result = await executeArchestraTool(
        GET_TRIGGER,
        { schedule_trigger_id: foreign.id },
        context,
      );

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Schedule trigger not found");
    });
  });

  describe("run history", () => {
    test("surfaces each run's kind, status and failure text", async ({
      makeScheduleTrigger,
      makeScheduleTriggerRun,
    }) => {
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: userId,
        enabled: true,
      });
      const blockedBy = {
        phase: "running" as const,
        runId: "16100000-0000-4000-8000-000000000001",
        runtimeTaskId: "16100000-0000-4000-8000-000000000002",
        startedAt: "2030-01-01T00:00:00.000Z",
        elapsedSeconds: 3600,
        deadline: "2030-01-01T04:00:00.000Z",
        maximumDurationSeconds: 14400,
      };
      const skipped = await ScheduleTriggerRunModel.recordDueRun({
        trigger,
        now: new Date(),
        skip: { blockedBy, error: "Previous run still in progress" },
      });
      expect(skipped).not.toBeNull();
      if (!skipped) throw new Error("Expected a recorded skip");
      await makeScheduleTriggerRun(trigger.id, { runKind: "manual" });

      const result = await executeArchestraTool(
        LIST_RUNS,
        { schedule_trigger_id: trigger.id },
        context,
      );

      expect(result.isError).toBe(false);
      const runs = (
        result.structuredContent as {
          runs: { id: string; completed_at: string | null }[];
        }
      ).runs;
      expect(runs).toHaveLength(2);
      const failed = runs.find((r) => r.id === skipped.id);
      expect(failed).toMatchObject({
        run_kind: "due",
        status: "failed",
        error: "Previous run still in progress",
        blocked_by: blockedBy,
      });
      expect(failed?.completed_at).not.toBeNull();
      const detail = await executeArchestraTool(
        GET_RUN,
        { schedule_trigger_id: trigger.id, run_id: skipped.id },
        context,
      );
      expect(detail.isError).toBe(false);
      expect(detail.structuredContent).toMatchObject({ blocked_by: blockedBy });
    });

    test("filters runs by status", async ({
      makeScheduleTrigger,
      makeScheduleTriggerRun,
    }) => {
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: userId,
      });
      const failed = await makeScheduleTriggerRun(trigger.id);
      await ScheduleTriggerRunModel.markCompleted({
        runId: failed.id,
        status: "failed",
        error: "boom",
      });
      await makeScheduleTriggerRun(trigger.id);

      const result = await executeArchestraTool(
        LIST_RUNS,
        { schedule_trigger_id: trigger.id, status: "failed" },
        context,
      );

      expect(
        (
          result.structuredContent as {
            runs: { id: string; completed_at: string | null }[];
          }
        ).runs.map((r) => r.id),
      ).toEqual([failed.id]);
    });

    test("get_schedule_trigger_run returns one run's error text", async ({
      makeScheduleTrigger,
      makeScheduleTriggerRun,
    }) => {
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: userId,
      });
      const run = await makeScheduleTriggerRun(trigger.id);
      await ScheduleTriggerRunModel.markCompleted({
        runId: run.id,
        status: "failed",
        error: "agent unavailable",
      });

      const result = await executeArchestraTool(
        GET_RUN,
        { schedule_trigger_id: trigger.id, run_id: run.id },
        context,
      );

      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        id: run.id,
        status: "failed",
        error: "agent unavailable",
      });
    });

    test("refuses a run id that belongs to a different schedule", async ({
      makeScheduleTrigger,
      makeScheduleTriggerRun,
    }) => {
      const [a, b] = await Promise.all([
        makeScheduleTrigger({
          organizationId,
          agentId: agent.id,
          actorUserId: userId,
        }),
        makeScheduleTrigger({
          organizationId,
          agentId: agent.id,
          actorUserId: userId,
        }),
      ]);
      const run = await makeScheduleTriggerRun(b.id);

      const result = await executeArchestraTool(
        GET_RUN,
        { schedule_trigger_id: a.id, run_id: run.id },
        context,
      );

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Schedule trigger run not found");
    });

    test("a project member may read runs of a schedule they do not own", async ({
      makeScheduleTrigger,
      makeScheduleTriggerRun,
      makeUser,
      makeMember,
    }) => {
      const owner = await makeUser();
      await makeMember(owner.id, organizationId, { role: "member" });
      const project = await projectService.create({
        organizationId,
        userId,
        name: "team-automation",
        description: null,
      });
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: owner.id,
        projectId: project.id,
      });
      const run = await makeScheduleTriggerRun(trigger.id);

      const result = await executeArchestraTool(
        LIST_RUNS,
        { schedule_trigger_id: trigger.id },
        context,
      );

      expect(result.isError).toBe(false);
      expect(
        (
          result.structuredContent as {
            runs: { id: string; completed_at: string | null }[];
          }
        ).runs.map((r) => r.id),
      ).toEqual([run.id]);
    });
  });

  describe("get_schedule_trigger_run_transcript", () => {
    test("returns the run's tool calls, including a review that could not be delivered", async ({
      makeScheduleTrigger,
      makeScheduleTriggerRun,
      makeConversation,
    }) => {
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: userId,
      });
      const run = await makeScheduleTriggerRun(trigger.id);
      const conversation = await makeConversation(agent.id, {
        userId,
        organizationId,
      });
      await ScheduleTriggerRunModel.setChatConversationId(
        run.id,
        conversation.id,
      );
      await MessageModel.bulkCreate([
        {
          conversationId: conversation.id,
          role: "user",
          content: {
            id: "m1",
            role: "user",
            parts: [{ type: "text", text: "Post the weekly summary." }],
          },
        },
        {
          conversationId: conversation.id,
          role: "assistant",
          content: {
            id: "m-reasoning",
            role: "assistant",
            parts: [{ type: "step-start" }, { type: "reasoning", text: "…" }],
          },
        },
        {
          conversationId: conversation.id,
          role: "assistant",
          content: {
            id: "m2",
            role: "assistant",
            parts: [
              { type: "reasoning", text: "thinking" },
              {
                type: "dynamic-tool",
                toolName: "archestra__execute_remedy_plan",
                toolCallId: "call-1",
                state: "output-available",
                input: { offer_id: "offer-1" },
                output: { ok: false, outcome: "review_unavailable" },
              },
              {
                type: "tool-call",
                toolCallId: "call-2",
                toolName: "slack__post_message",
                args: { channel: "#metrics" },
              },
              {
                type: "dynamic-tool",
                toolName: "archestra__transfer_credential",
                toolCallId: "call-3",
                state: "output-available",
                // Stored as a JSON string, as some clients send arguments.
                input: JSON.stringify({
                  agent_id: "a1",
                  environment: [
                    { key: "TOKEN", type: "secret", value: "s3cret-value" },
                  ],
                }),
                output: { ok: true },
              },
              {
                type: "tool-result",
                toolCallId: "call-2",
                toolName: "slack__post_message",
                result: { blocked: true },
              },
              { type: "text", text: "The post needs approval." },
              {
                type: "blocked-tool",
                toolName: "slack__post_message",
                toolArguments: JSON.stringify({
                  environment: [
                    { key: "TOKEN", type: "secret", value: "blocked-secret" },
                  ],
                }),
                reason: "needs human approval",
                fullRefusal:
                  "Blocked: needs human approval (review_unavailable)",
              },
              {
                type: "data-subagent-tool-call",
                data: {
                  parentToolCallId: "call-1",
                  toolCallId: "child-1",
                  toolName: "posthog__query",
                  input: {
                    environment: [
                      { key: "KEY", type: "secret", value: "child-secret" },
                    ],
                  },
                  state: "output-error",
                  errorText: "Blocked by policy",
                },
              },
              {
                type: "data-hook-run",
                data: { hook: "pre-tool", outcome: "denied" },
              },
              {
                type: "data-mcp-task",
                data: { status: "failed", taskId: "task-1" },
              },
              { type: "file", mediaType: "image/png", url: "data:," },
            ],
          },
        },
      ]);
      await ScheduleTriggerRunModel.markCompleted({
        runId: run.id,
        status: "failed",
        error: "Human review was unavailable",
      });

      const result = await executeArchestraTool(
        GET_RUN_TRANSCRIPT,
        { schedule_trigger_id: trigger.id, run_id: run.id },
        context,
      );

      expect(result.isError).toBe(false);
      expect(result.structuredContent).toEqual({
        run: expect.objectContaining({ id: run.id, status: "failed" }),
        session_id: `scheduled-${run.id}`,
        source: "conversation",
        truncated: false,
        messages: [
          {
            role: "user",
            parts: [{ type: "text", text: "Post the weekly summary." }],
          },
          {
            role: "assistant",
            parts: [
              {
                type: "tool",
                tool_name: "archestra__execute_remedy_plan",
                tool_call_id: "call-1",
                state: "output-available",
                input: JSON.stringify({ offer_id: "offer-1" }),
                output: JSON.stringify({
                  ok: false,
                  outcome: "review_unavailable",
                }),
              },
              {
                type: "tool",
                tool_name: "slack__post_message",
                tool_call_id: "call-2",
                state: "tool-call",
                input: JSON.stringify({ channel: "#metrics" }),
              },
              {
                type: "tool",
                tool_name: "archestra__transfer_credential",
                tool_call_id: "call-3",
                state: "output-available",
                input: expect.not.stringContaining("s3cret-value"),
                output: JSON.stringify({ ok: true }),
              },
              {
                type: "tool",
                tool_name: "slack__post_message",
                tool_call_id: "call-2",
                state: "tool-result",
                output: JSON.stringify({ blocked: true }),
              },
              { type: "text", text: "The post needs approval." },
              {
                type: "tool",
                tool_name: "slack__post_message",
                state: "blocked",
                input: expect.not.stringContaining("blocked-secret"),
                error_text:
                  "Blocked: needs human approval (review_unavailable)",
              },
              {
                type: "tool",
                tool_name: "posthog__query",
                tool_call_id: "child-1",
                parent_tool_call_id: "call-1",
                state: "output-error",
                input: expect.not.stringContaining("child-secret"),
                error_text: "Blocked by policy",
              },
              {
                type: "data-mcp-task",
                output: JSON.stringify({ status: "failed", taskId: "task-1" }),
              },
              { type: "file" },
            ],
          },
        ],
      });
    });

    test("returns hook runs only to an agent admin while the chat is in debug mode", async ({
      makeScheduleTrigger,
      makeScheduleTriggerRun,
      makeConversation,
    }) => {
      config.hooks.enabled = true;
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: userId,
      });
      const run = await makeScheduleTriggerRun(trigger.id);
      const conversation = await makeConversation(agent.id, {
        userId,
        organizationId,
      });
      await ScheduleTriggerRunModel.setChatConversationId(
        run.id,
        conversation.id,
      );
      await MessageModel.create({
        conversationId: conversation.id,
        role: "assistant",
        content: {
          id: "run-reply",
          role: "assistant",
          parts: [
            { type: "text", text: "Done." },
            {
              type: "data-hook-run",
              data: { hookEventName: "PreToolUse", stdout: "hook output" },
            },
          ],
        },
      });
      const setDebug = (enabled: boolean) =>
        ConversationModel.setHooksDebugEnabled({
          id: conversation.id,
          userId,
          organizationId,
          enabled,
        });
      const partTypes = async () => {
        const result = await executeArchestraTool(
          GET_RUN_TRANSCRIPT,
          { schedule_trigger_id: trigger.id, run_id: run.id },
          context,
        );
        expect(result.isError, textOf(result)).toBe(false);
        return (
          result.structuredContent as {
            messages: { parts: { type: string }[] }[];
          }
        ).messages.flatMap((m) => m.parts.map((p) => p.type));
      };
      await setDebug(true);

      // The actor reads its own transcript without the oversight bar, but a
      // non-admin never gets hook output.
      expect(await partTypes()).toEqual(["text"]);

      await MemberModel.updateRole(userId, organizationId, "admin");
      expect(await partTypes()).toEqual(["text", "data-hook-run"]);

      await setDebug(false);
      expect(await partTypes()).toEqual(["text"]);
    });

    test("reads a run without a conversation without creating one", async ({
      makeScheduleTrigger,
      makeScheduleTriggerRun,
    }) => {
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: userId,
      });
      const run = await makeScheduleTriggerRun(trigger.id);

      const result = await executeArchestraTool(
        GET_RUN_TRANSCRIPT,
        { schedule_trigger_id: trigger.id, run_id: run.id },
        context,
      );

      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        source: "none",
        messages: [],
      });
      expect(
        (await ScheduleTriggerRunModel.findById(run.id))?.chatConversationId,
      ).toBeNull();
    });

    test("a project member sees a shared run's status but not its transcript", async ({
      makeScheduleTrigger,
      makeScheduleTriggerRun,
      makeUser,
      makeMember,
    }) => {
      const owner = await makeUser();
      await makeMember(owner.id, organizationId, { role: "member" });
      const project = await projectService.create({
        organizationId,
        userId,
        name: "shared-automation",
        description: null,
      });
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: owner.id,
        projectId: project.id,
      });
      const run = await makeScheduleTriggerRun(trigger.id);

      const status = await executeArchestraTool(
        GET_RUN,
        { schedule_trigger_id: trigger.id, run_id: run.id },
        context,
      );
      expect(status.isError).toBe(false);

      const transcript = await executeArchestraTool(
        GET_RUN_TRANSCRIPT,
        { schedule_trigger_id: trigger.id, run_id: run.id },
        context,
      );
      expect(transcript.isError).toBe(true);
      expect(textOf(transcript)).toContain(
        "organization-wide Projects read access",
      );
    });

    test("another member's transcript needs org-wide Projects read and log:admin", async ({
      makeScheduleTrigger,
      makeScheduleTriggerRun,
      makeUser,
      makeMember,
      makeCustomRole,
      makeConversation,
    }) => {
      const owner = await makeUser();
      await makeMember(owner.id, organizationId, { role: "member" });
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: owner.id,
      });
      const run = await makeScheduleTriggerRun(trigger.id);
      const conversation = await makeConversation(agent.id, {
        userId: owner.id,
        organizationId,
      });
      await ScheduleTriggerRunModel.setChatConversationId(
        run.id,
        conversation.id,
      );
      await MessageModel.bulkCreate([
        {
          conversationId: conversation.id,
          role: "assistant",
          content: {
            id: "run-reply",
            role: "assistant",
            parts: [{ type: "text", text: "The scheduled run needs review." }],
          },
        },
      ]);
      const args = { schedule_trigger_id: trigger.id, run_id: run.id };

      // Organization-wide Projects read, without log:admin.
      const projectReader = await makeCustomRole(organizationId, {
        permission: { project: ["read"] },
      });
      await MemberModel.updateRole(userId, organizationId, projectReader.role);
      const key = { organizationId, resource: "project" as const, scope: "*" };
      const wildcard = await ResourcePermissionPolicyModel.find(key);
      await ResourcePermissionPolicyModel.replace({
        ...key,
        revision: wildcard?.revision ?? 0,
        grants: [{ subject: { type: "user", id: userId }, actions: ["read"] }],
      });
      expect((await executeArchestraTool(GET_RUN, args, context)).isError).toBe(
        false,
      );
      const denied = await executeArchestraTool(
        GET_RUN_TRANSCRIPT,
        args,
        context,
      );
      expect(denied.isError).toBe(true);
      expect(textOf(denied)).toContain("log:admin");

      await MemberModel.updateRole(userId, organizationId, "admin");
      const allowed = await executeArchestraTool(
        GET_RUN_TRANSCRIPT,
        args,
        context,
      );
      expect(allowed.isError, textOf(allowed)).toBe(false);
      expect(allowed.structuredContent).toMatchObject({
        source: "conversation",
        messages: [
          {
            role: "assistant",
            parts: [{ type: "text", text: "The scheduled run needs review." }],
          },
        ],
      });
    });

    test("refuses a run of another member's schedule", async ({
      makeScheduleTrigger,
      makeScheduleTriggerRun,
      makeUser,
      makeMember,
    }) => {
      const stranger = await makeUser();
      await makeMember(stranger.id, organizationId, { role: "member" });
      const theirs = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: stranger.id,
      });
      const run = await makeScheduleTriggerRun(theirs.id);

      const result = await executeArchestraTool(
        GET_RUN_TRANSCRIPT,
        { schedule_trigger_id: theirs.id, run_id: run.id },
        context,
      );

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("do not have access");
    });
  });

  describe("mutations", () => {
    test("disable then enable flips the schedule", async ({
      makeScheduleTrigger,
    }) => {
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: userId,
        enabled: true,
      });

      const disabled = await executeArchestraTool(
        DISABLE_TRIGGER,
        { schedule_trigger_id: trigger.id },
        context,
      );
      expect(disabled.isError).toBe(false);
      expect(disabled.structuredContent).toMatchObject({ enabled: false });

      await drainBackgroundWork();
      const enabled = await executeArchestraTool(
        ENABLE_TRIGGER,
        { schedule_trigger_id: trigger.id },
        context,
      );
      expect(enabled.isError).toBe(false);
      expect(enabled.structuredContent).toMatchObject({ enabled: true });
      await drainBackgroundWork();
      const { data } = await AuditLogModel.findPaginated({
        organizationId,
        resourceType: "scheduleTrigger",
        limit: 10,
        offset: 0,
      });
      expect(data).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: "scheduleTrigger.updated",
            before: expect.objectContaining({ enabled: true }),
            after: expect.objectContaining({ enabled: false }),
          }),
          expect.objectContaining({
            action: "scheduleTrigger.updated",
            before: expect.objectContaining({ enabled: false }),
            after: expect.objectContaining({ enabled: true }),
          }),
        ]),
      );
    });

    test("a project member cannot disable a schedule they do not act as", async ({
      makeScheduleTrigger,
      makeUser,
      makeMember,
    }) => {
      const owner = await makeUser();
      await makeMember(owner.id, organizationId, { role: "member" });
      const project = await projectService.create({
        organizationId,
        userId,
        name: "read-only-for-me",
        description: null,
      });
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: owner.id,
        projectId: project.id,
        enabled: true,
      });

      const result = await executeArchestraTool(
        DISABLE_TRIGGER,
        { schedule_trigger_id: trigger.id },
        context,
      );

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("do not have access");
    });

    test("run_schedule_trigger_now records a manual run and queues its execution", async ({
      makeScheduleTrigger,
    }) => {
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: userId,
      });

      const started = await executeArchestraTool(
        RUN_NOW,
        { schedule_trigger_id: trigger.id },
        context,
      );

      expect(started.isError).toBe(false);
      expect(started.structuredContent).toMatchObject({
        trigger_id: trigger.id,
        run_kind: "manual",
        status: "running",
      });

      const history = await executeArchestraTool(
        LIST_RUNS,
        { schedule_trigger_id: trigger.id },
        context,
      );
      expect(
        (
          history.structuredContent as {
            runs: { id: string; completed_at: string | null }[];
          }
        ).runs.map((r) => r.id),
      ).toEqual([(started.structuredContent as { id: string }).id]);

      // A run row nobody queued would sit at `running` forever, which is
      // exactly the failure this tool is meant to make visible.
      expect(
        await TaskModel.findActivePayloadValues(
          "schedule_trigger_run_execute",
          "triggerId",
        ),
      ).toContain(trigger.id);
      await drainBackgroundWork();
      const { data } = await AuditLogModel.findPaginated({
        organizationId,
        resourceType: "scheduleTrigger",
        limit: 10,
        offset: 0,
      });
      expect(data).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: "scheduleTrigger.triggered",
            resourceId: trigger.id,
            after: expect.objectContaining({
              runId: started.structuredContent?.id,
              status: "running",
            }),
          }),
        ]),
      );
    });
  });

  describe("RBAC", () => {
    test("a role without project permissions cannot read schedules", async ({
      makeScheduleTrigger,
      makeCustomRole,
    }) => {
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: userId,
      });
      const role = await makeCustomRole(organizationId, { permission: {} });
      await MemberModel.updateRole(userId, organizationId, role.role);

      for (const tool of [LIST_TRIGGERS, GET_TRIGGER, LIST_RUNS]) {
        const result = await executeArchestraTool(
          tool,
          tool === LIST_TRIGGERS ? {} : { schedule_trigger_id: trigger.id },
          context,
        );
        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/permission/i);
      }
    });

    test("a read-only project role cannot start a run", async ({
      makeScheduleTrigger,
      makeCustomRole,
    }) => {
      const trigger = await makeScheduleTrigger({
        organizationId,
        agentId: agent.id,
        actorUserId: userId,
      });
      const role = await makeCustomRole(organizationId, {
        permission: { project: ["read"] },
      });
      await MemberModel.updateRole(userId, organizationId, role.role);

      const denied = await executeArchestraTool(
        RUN_NOW,
        { schedule_trigger_id: trigger.id },
        context,
      );
      expect(denied.isError).toBe(true);
      expect(textOf(denied)).toMatch(/permission/i);

      const allowed = await executeArchestraTool(
        GET_TRIGGER,
        { schedule_trigger_id: trigger.id },
        context,
      );
      expect(allowed.isError).toBe(false);
    });
  });
});
