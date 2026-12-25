import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import {
  A2AContextModel,
  A2ATaskModel,
  AgentRunModel,
  AgentWorkspaceModel,
} from "@/models";
import AuditLogModel from "@/models/audit-log";
import SkillModel from "@/models/skill";
import TeamModel from "@/models/team";
import { kubernetesAgentRuntimeBackendDriver as backend } from "@/services/agent-runtime/backends/kubernetes";
import { afterEach, beforeEach, describe, expect, test, vi } from "@/test";
import type { Agent } from "@/types";
import { type ArchestraContext, executeArchestraTool } from ".";
import { captureToolAuditBefore, recordToolAudit } from "./audit";

const toolName = (shortName: string) =>
  `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${shortName}`;

const MANIFEST = [
  "---",
  "name: audit-probe",
  "description: A skill for audit tests.",
  "---",
  "",
  "# audit-probe",
  "Original instructions.",
].join("\n");

/**
 * Mutating Archestra MCP tools must write org-audit rows with the same event
 * vocabulary and snapshots as their /api/* twins — the MCP surface bypasses
 * the HTTP audit hook entirely, so the dispatch-level writer is the only
 * trail for chat/gateway-driven admin mutations.
 */
describe("archestra tool audit records", () => {
  afterEach(() => vi.restoreAllMocks());
  let testAgent: Agent;
  let organizationId: string;
  let adminUserId: string;
  let mockContext: ArchestraContext;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    const org = await makeOrganization();
    organizationId = org.id;
    const user = await makeUser();
    adminUserId = user.id;
    await makeMember(user.id, org.id, { role: "admin" });
    testAgent = await makeAgent({
      name: "Audit Test Agent",
      organizationId: org.id,
    });
    mockContext = {
      agent: { id: testAgent.id, name: testAgent.name },
      userId: user.id,
      organizationId: org.id,
    };
  });

  async function findRows(resourceType: string) {
    // the audit write is fire-and-forget; give it a beat to land
    await new Promise((r) => setTimeout(r, 100));
    const { data } = await AuditLogModel.findPaginated({
      organizationId,
      resourceType,
      limit: 20,
      offset: 0,
    });
    return data;
  }

  test("a permissions update audits the grants before and after, and an unchanged one adds no row", async () => {
    const admin = {
      subject: { type: "role", id: "admin" },
      actions: ["read", "use", "update", "delete", "manage-permissions"],
    };
    const editor = {
      subject: { type: "role", id: "editor" },
      actions: ["read"],
    };
    const save = async (grants: unknown[]) => {
      const current = await executeArchestraTool(
        toolName("get_resource_permissions"),
        { resource: "skill", scope: "*" },
        mockContext,
      );
      return executeArchestraTool(
        toolName("update_resource_permissions"),
        {
          resource: "skill",
          scope: "*",
          revision: (current.structuredContent as { revision: number })
            .revision,
          grants,
        },
        mockContext,
      );
    };

    expect((await save([admin, editor])).isError).toBe(false);
    const rows = await findRows("resourcePermissions");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "resourcePermissions.updated",
      outcome: "success",
      actorId: adminUserId,
      resourceId: "*",
      after: { resource: "skill", scope: "*", grants: [admin, editor] },
    });

    expect((await save([admin, editor])).isError).toBe(false);
    expect(await findRows("resourcePermissions")).toHaveLength(1);
  });

  test("creating, changing and deleting a hook each write the row the hooks route writes", async ({
    makeInternalAgent,
  }) => {
    const target = await makeInternalAgent({ organizationId });

    const created = await executeArchestraTool(
      toolName("create_hook"),
      {
        agent_id: target.id,
        event: "pre_tool_use",
        file_name: "check.py",
        content: "print('one')",
      },
      mockContext,
    );
    expect(created.isError).toBe(false);
    const hookId = (created.structuredContent as { hook: { id: string } }).hook
      .id;
    await executeArchestraTool(
      toolName("update_hook"),
      { id: hookId, content: "print('two')" },
      mockContext,
    );
    await executeArchestraTool(
      toolName("delete_hook"),
      { id: hookId },
      mockContext,
    );

    const rows = await findRows("hook");
    expect(rows.map((row) => row.action).sort()).toEqual([
      "hook.created",
      "hook.deleted",
      "hook.updated",
    ]);
    expect(rows.every((row) => row.resourceId === hookId)).toBe(true);
  });

  test("skill policy changes audit revisions and counts, while unchanged patches do not add rows", async ({
    makeInternalAgent,
    makeSkill,
  }) => {
    const target = await makeInternalAgent({ organizationId });
    const skill = await makeSkill(organizationId, { access: "org" });
    const patch = {
      mode: "manual",
      operations: [
        {
          op: "add",
          disposition: "allow",
          reference: { source: "native", skillId: skill.id },
        },
      ],
    };
    const change = (expectedRevision: number) =>
      executeArchestraTool(
        toolName("patch_agent_skill_policy"),
        { id: target.id, patch: { ...patch, expectedRevision } },
        mockContext,
      );
    expect((await change(0)).isError).toBe(false);
    const rows = await findRows("agent");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "agent.updated",
      outcome: "success",
      actorId: adminUserId,
      resourceId: target.id,
      before: {
        activationSkillMode: "all",
        activationSkillPolicyRevision: 0,
        activationSkillRuleCounts: { allowed: 0, excluded: 0 },
      },
      after: {
        activationSkillMode: "manual",
        activationSkillPolicyRevision: 1,
        activationSkillRuleCounts: { allowed: 1, excluded: 0 },
      },
    });
    expect(JSON.stringify(rows)).not.toContain(skill.id);
    expect((await change(1)).isError).toBe(false);
    expect(await findRows("agent")).toHaveLength(1);
    expect((await change(0)).isError).toBe(true);
    const withFailure = await findRows("agent");
    expect(withFailure).toHaveLength(2);
    expect(withFailure.find((row) => row.outcome === "failure")).toMatchObject({
      resourceId: target.id,
      action: "agent.updated",
    });
  });

  test("MCP workspace writes and deletion record changes without file contents", async () => {
    vi.spyOn(backend, "isEnabled", "get").mockReturnValue(true);
    vi.spyOn(backend, "accessWorkspaceFile").mockResolvedValue({
      path: "notes.txt",
      size: 7,
      sha256: "file-digest",
    });
    vi.spyOn(backend, "releaseRun").mockResolvedValue(undefined);
    vi.spyOn(backend, "deleteWorkspace").mockResolvedValue(undefined);
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: adminUserId,
    });
    const task = await A2ATaskModel.create({
      contextId: context.id,
      agentId: testAgent.id,
      state: "TASK_STATE_COMPLETED",
    });
    const run = await AgentRunModel.create({
      organizationId,
      agentId: testAgent.id,
      taskId: task.id,
      actorKind: "user",
      actorId: adminUserId,
      actorUserId: adminUserId,
      backend: "kubernetes",
      runtimeScope: "test",
      workloadName: `audit-${task.id}`,
    });
    await AgentWorkspaceModel.create({
      organizationId,
      agentId: testAgent.id,
      actorKind: "user",
      actorId: adminUserId,
      backend: "kubernetes",
      runtimeScope: "test",
      workloadName: run.workloadName,
      state: "idle",
      lastTaskId: task.id,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const write = await executeArchestraTool(
      toolName("write_workspace_file"),
      {
        run_id: task.id,
        path: "notes.txt",
        content: "private workspace content",
        encoding: "utf8",
        overwrite: false,
      },
      mockContext,
    );
    expect(write.isError).toBe(false);
    const writtenRows = await findRows("agentRun");
    expect(writtenRows).toHaveLength(1);
    expect(writtenRows[0]).toMatchObject({
      action: "agentRun.updated",
      actorId: adminUserId,
      resourceId: task.id,
      before: { workspaceFile: { path: "notes.txt", writeApplied: false } },
      after: {
        workspaceFile: {
          path: "notes.txt",
          writeApplied: true,
          size: 7,
          sha256: "file-digest",
        },
      },
    });
    expect(JSON.stringify(writtenRows)).not.toContain(
      "private workspace content",
    );
    const deleted = await executeArchestraTool(
      toolName("delete_workspace"),
      {
        run_id: task.id,
        confirm_delete: true,
      },
      mockContext,
    );
    expect(deleted.isError).toBe(false);
    const rows = await findRows("agentRun");
    expect(rows).toHaveLength(2);
    expect(
      rows.find(
        (row) => row.httpPath === "mcp-tool:archestra__delete_workspace",
      ),
    ).toMatchObject({
      action: "agentRun.updated",
      actorId: adminUserId,
      resourceId: task.id,
      before: { workspaceState: "idle" },
      after: { workspaceState: "deleted" },
    });
  });

  test("audits an MCP continuation's new task without retaining its message", async () => {
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: adminUserId,
    });
    const previous = await A2ATaskModel.create({
      contextId: context.id,
      agentId: testAgent.id,
      state: "TASK_STATE_COMPLETED",
    });
    const args = {
      run_id: previous.id,
      message: "Private follow-up instructions",
    };
    const capture = await captureToolAuditBefore({
      toolName: toolName("steer_agent_run"),
      args,
      organizationId,
      userId: adminUserId,
    });
    expect(capture).not.toBeNull();
    if (!capture) throw new Error("Missing continuation audit registration");
    const continuation = await A2ATaskModel.create({
      contextId: context.id,
      agentId: testAgent.id,
      state: "TASK_STATE_SUBMITTED",
    });
    await AgentWorkspaceModel.create({
      id: previous.id,
      organizationId,
      agentId: testAgent.id,
      actorKind: "user",
      actorId: adminUserId,
      backend: "kubernetes",
      runtimeScope: "test",
      workloadName: `test-${previous.id}`,
      state: "active",
      activeTaskId: continuation.id,
      lastTaskId: continuation.id,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    await recordToolAudit({
      capture,
      toolName: toolName("steer_agent_run"),
      args,
      result: {
        content: [],
        structuredContent: { status: "continued", run_id: previous.id },
      },
    });
    const rows = await findRows("agentRun");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "agentRun.created",
      actorId: adminUserId,
      resourceId: previous.id,
      before: null,
      after: {
        taskId: continuation.id,
        agentId: testAgent.id,
        state: "TASK_STATE_SUBMITTED",
      },
    });
    expect(JSON.stringify(rows)).not.toContain(args.message);

    // A live steer produces no new run and must not claim one was created.
    await recordToolAudit({
      capture,
      toolName: toolName("steer_agent_run"),
      args,
      result: {
        content: [],
        structuredContent: { status: "steered", run_id: previous.id },
      },
    });
    expect(await findRows("agentRun")).toHaveLength(1);
  });

  test("create_team writes team.created with the created id and after-state", async () => {
    const result = await executeArchestraTool(
      toolName("create_team"),
      { name: "Audit Eng", description: "eng" },
      mockContext,
    );
    expect(result.isError).toBe(false);

    const rows = await findRows("team");
    const row = rows.find((r) => r.action === "team.created");
    expect(row).toBeDefined();
    expect(row?.outcome).toBe("success");
    expect(row?.actorId).toBe(adminUserId);
    expect(row?.httpPath).toBe("mcp-tool:archestra__create_team");
    expect(row?.resourceId).toBeTruthy();
    expect(row?.resourceName).toBe("Audit Eng");
    expect(row?.before).toBeNull();
    expect(row?.after).toMatchObject({ name: "Audit Eng" });
  });

  test("edit_team writes team.updated with a before/after name diff", async () => {
    const team = await TeamModel.create({
      name: "Old Name",
      organizationId,
      createdBy: adminUserId,
    });

    const result = await executeArchestraTool(
      toolName("edit_team"),
      { id: team.id, name: "New Name" },
      mockContext,
    );
    expect(result.isError).toBe(false);

    const rows = await findRows("team");
    const row = rows.find((r) => r.action === "team.updated");
    expect(row?.resourceId).toBe(team.id);
    // Post-state name wins — the row records the name resulting from the edit.
    expect(row?.resourceName).toBe("New Name");
    expect(row?.before).toMatchObject({ name: "Old Name" });
    expect(row?.after).toMatchObject({ name: "New Name" });
  });

  test("delete_team writes team.deleted with before-state and no after", async () => {
    const team = await TeamModel.create({
      name: "Doomed",
      organizationId,
      createdBy: adminUserId,
    });

    const result = await executeArchestraTool(
      toolName("delete_team"),
      { id: team.id },
      mockContext,
    );
    expect(result.isError).toBe(false);

    const rows = await findRows("team");
    const row = rows.find((r) => r.action === "team.deleted");
    expect(row?.resourceId).toBe(team.id);
    // Deletes have no after-state; the name survives via the before snapshot.
    expect(row?.resourceName).toBe("Doomed");
    expect(row?.before).toMatchObject({ name: "Doomed" });
    expect(row?.after).toBeNull();
  });

  test("update_skill writes skill.updated resolving the target by name", async () => {
    const skill = await SkillModel.createWithFiles({
      skill: {
        organizationId,
        authorId: adminUserId,
        name: "audit-probe",
        description: "A skill for audit tests.",
        content: "# audit-probe\nOriginal instructions.",
        metadata: {},
        sourceType: "manual",
      },
      files: [],
    });
    expect(skill).not.toBeNull();

    const updated = MANIFEST.replace(
      "Original instructions.",
      "Updated instructions.",
    );
    const result = await executeArchestraTool(
      toolName("update_skill"),
      { name: "audit-probe", content: updated },
      mockContext,
    );
    expect(result.isError).toBe(false);

    const rows = await findRows("skill");
    const row = rows.find((r) => r.action === "skill.updated");
    expect(row?.resourceId).toBe(skill?.id);
    expect(row?.before?.content).toContain("Original instructions.");
    expect(row?.after?.content).toContain("Updated instructions.");
  });

  test("create_skill writes skill.created and resolves the created row", async () => {
    const result = await executeArchestraTool(
      toolName("create_skill"),
      { content: MANIFEST },
      mockContext,
    );
    expect(result.isError).toBe(false);

    const rows = await findRows("skill");
    const row = rows.find((r) => r.action === "skill.created");
    expect(row?.outcome).toBe("success");
    expect(row?.resourceId).toBeTruthy();
    expect(row?.after).toMatchObject({ name: "audit-probe" });
  });

  test("a failed mutation writes an outcome=failure row", async () => {
    const result = await executeArchestraTool(
      toolName("edit_team"),
      { id: "00000000-0000-0000-0000-000000000000", name: "Nope" },
      mockContext,
    );
    expect(result.isError).toBe(true);

    const rows = await findRows("team");
    const row = rows.find((r) => r.action === "team.updated");
    expect(row?.outcome).toBe("failure");
    expect(row?.after).toBeNull();
  });

  test("read-only tools write no audit rows", async () => {
    const result = await executeArchestraTool(
      toolName("list_teams"),
      {},
      mockContext,
    );
    expect(result.isError).toBe(false);

    const rows = await findRows("team");
    expect(rows).toHaveLength(0);
  });
});
