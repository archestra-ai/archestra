// oxlint-disable typescript/no-explicit-any -- test

import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import ConversationModel from "@/models/conversation";
import { ProjectLabelModel } from "@/models/entity-labels";
import FileModel from "@/models/file";
import { projectService } from "@/services/project";
import { fileStore } from "@/skills-sandbox/file-store";
import { beforeEach, describe, expect, test } from "@/test";
import { shareForTest } from "@/test/sharing";
import type { Agent } from "@/types";
import { type ArchestraContext, executeArchestraTool } from ".";

const TOOL_NAME = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_project_from_conversation`;
const LIST_TOOL_NAME = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}list_projects`;
const GET_TOOL_NAME = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}get_project`;
const LINK_TOOL_NAME = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}link_app_to_project`;
const UNLINK_TOOL_NAME = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}unlink_app_from_project`;

describe("create_project_from_conversation tool", () => {
  let agent: Agent;
  let userId: string;
  let organizationId: string;
  let baseContext: ArchestraContext;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    userId = user.id;
    organizationId = org.id;
    agent = await makeAgent({ organizationId });
    baseContext = {
      agent: { id: agent.id, name: agent.name },
      userId,
      organizationId,
    };
  });

  test("creates a project from the current chat and moves its files", async ({
    makeConversation,
  }) => {
    const conv = await makeConversation(agent.id, {
      userId,
      organizationId,
      title: "Research chat",
    });
    await fileStore.put({
      organizationId,
      userId,
      projectId: null,
      conversationId: conv.id,
      filename: "notes.md",
      mimeType: "text/plain",
      sizeBytes: 3,
      data: Buffer.from("abc"),
    });

    const result = await executeArchestraTool(
      TOOL_NAME,
      { labels: [{ key: "stage", value: "draft" }] },
      { ...baseContext, conversationId: conv.id },
    );

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      success: true,
      project_name: "Research chat",
      files_transferred: 1,
    });
    const projectId = (result.structuredContent as { project_id: string })
      .project_id;
    const meta = await ConversationModel.getOwnedMeta({
      id: conv.id,
      userId,
      organizationId,
    });
    expect(meta?.projectId).toBe(projectId);
    expect(await ProjectLabelModel.getLabelsFor(projectId)).toMatchObject([
      { key: "stage", value: "draft" },
    ]);
    expect(
      await FileModel.listByProject({ organizationId, projectId }),
    ).toHaveLength(1);
  });

  test("errors without an active chat conversation", async () => {
    const result = await executeArchestraTool(TOOL_NAME, {}, baseContext);
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "requires an active chat conversation",
    );
  });
});

describe("project read tools (list_projects, get_project)", () => {
  let agent: Agent;
  let userId: string;
  let organizationId: string;
  let baseContext: ArchestraContext;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    userId = user.id;
    organizationId = org.id;
    agent = await makeAgent({ organizationId });
    baseContext = {
      agent: { id: agent.id, name: agent.name },
      userId,
      organizationId,
    };
  });

  /** A second member's project, optionally shared with the whole org. */
  async function makeForeignProject(
    makeUser: any,
    makeMember: any,
    name: string,
    shareWithOrg: boolean,
  ) {
    const stranger = await makeUser();
    await makeMember(stranger.id, organizationId, { role: "admin" });
    const project = await projectService.create({
      organizationId,
      userId: stranger.id,
      name,
      description: null,
    });
    if (shareWithOrg) {
      await shareForTest({
        resource: "project",
        scope: project.id,
        organizationId,
        visibility: "organization",
        teamIds: [],
      });
    }
    return { project, strangerId: stranger.id as string };
  }

  test("says how many projects matched when it lists only the first ones", async () => {
    for (let i = 0; i < 101; i++) {
      await projectService.create({
        organizationId,
        userId,
        name: `bulk-${String(i).padStart(3, "0")}`,
        description: null,
      });
    }

    const result = await executeArchestraTool(LIST_TOOL_NAME, {}, baseContext);

    expect(result.isError).toBe(false);
    expect(
      (result.structuredContent as { projects: unknown[] }).projects,
    ).toHaveLength(100);
    expect(JSON.stringify(result.content)).toContain(
      "showing the first 100 of 101; narrow with query.",
    );
  });

  test("lists own and shared projects but not another member's private one", async ({
    makeUser,
    makeMember,
  }) => {
    const mine = await projectService.create({
      organizationId,
      userId,
      name: "mine",
      description: null,
    });
    const { project: shared } = await makeForeignProject(
      makeUser,
      makeMember,
      "shared-with-org",
      true,
    );
    const { project: hidden } = await makeForeignProject(
      makeUser,
      makeMember,
      "strangers-private",
      false,
    );

    const result = await executeArchestraTool(LIST_TOOL_NAME, {}, baseContext);

    expect(result.isError).toBe(false);
    const ids = (
      result.structuredContent as { projects: { id: string }[] }
    ).projects.map((p) => p.id);
    expect(ids).toContain(mine.id);
    expect(ids).toContain(shared.id);
    expect(ids).not.toContain(hidden.id);
  });

  test("narrows a project admin's list by access, reaching oversight rows through others", async ({
    makeUser,
    makeMember,
  }) => {
    const admin = await makeUser();
    await makeMember(admin.id, organizationId, { role: "admin" });
    const adminContext = { ...baseContext, userId: admin.id };
    const mine = await projectService.create({
      organizationId,
      userId: admin.id,
      name: "admins-own",
      description: null,
    });
    const { project: orgShared } = await makeForeignProject(
      makeUser,
      makeMember,
      "shared-with-org",
      true,
    );
    const { project: foreignPrivate } = await makeForeignProject(
      makeUser,
      makeMember,
      "strangers-private",
      false,
    );

    const listIds = async (access?: string[]) => {
      const result = await executeArchestraTool(
        LIST_TOOL_NAME,
        access ? { access } : {},
        adminContext,
      );
      expect(result.isError).toBe(false);
      return (
        result.structuredContent as { projects: { id: string }[] }
      ).projects
        .map((p) => p.id)
        .sort();
    };

    // Omitted keeps today's behaviour: the admin's wildcard grant reaches
    // every project.
    expect(await listIds()).toEqual(
      [mine.id, orgShared.id, foreignPrivate.id].sort(),
    );
    expect(await listIds(["mine"])).toEqual([mine.id]);
    expect(await listIds(["org"])).toEqual([orgShared.id]);
    expect(await listIds(["others"])).toEqual([foreignPrivate.id]);
  });

  test("narrows the list by query", async () => {
    await projectService.create({
      organizationId,
      userId,
      name: "quarterly-planning",
      description: null,
    });
    await projectService.create({
      organizationId,
      userId,
      name: "unrelated",
      description: null,
    });

    const result = await executeArchestraTool(
      LIST_TOOL_NAME,
      { query: "quarterly" },
      baseContext,
    );

    expect(result.isError).toBe(false);
    expect(
      (
        result.structuredContent as { projects: { name: string }[] }
      ).projects.map((p) => p.name),
    ).toEqual(["quarterly-planning"]);
  });

  test("returns a project's instructions and files in one call", async () => {
    const project = await projectService.create({
      organizationId,
      userId,
      name: "with-context",
      description: null,
    });
    await projectService.setInstructions({
      id: project.id,
      organizationId,
      userId,
      content: "# House rules\nAlways cite sources.",
    });
    await fileStore.put({
      organizationId,
      userId,
      projectId: project.id,
      conversationId: null,
      filename: "spec.md",
      mimeType: "text/plain",
      sizeBytes: 4,
      data: Buffer.from("spec"),
    });

    const result = await executeArchestraTool(
      GET_TOOL_NAME,
      { project_id: project.id },
      baseContext,
    );

    expect(result.isError).toBe(false);
    const out = result.structuredContent as {
      id: string;
      instructions: string;
      instructions_truncated: boolean;
      files: { filename: string }[];
    };
    expect(out.id).toBe(project.id);
    expect(out.instructions).toContain("Always cite sources.");
    expect(out.instructions_truncated).toBe(false);
    expect(out.files.map((f) => f.filename)).toContain("spec.md");
  });

  test("lists the project's linked apps", async ({ makeApp }) => {
    const project = await projectService.create({
      organizationId,
      userId,
      name: "with-apps",
      description: null,
    });
    const tracker = await makeApp({
      organizationId,
      authorId: userId,
      name: "Vendor tracker",
    });
    await projectService.linkApp({
      id: project.id,
      appId: tracker.id,
      organizationId,
      userId,
    });

    const result = await executeArchestraTool(
      GET_TOOL_NAME,
      { project_id: project.id },
      baseContext,
    );

    expect(result.isError).toBe(false);
    expect(
      (result.structuredContent as { apps: { id: string; name: string }[] })
        .apps,
    ).toEqual([
      expect.objectContaining({ id: tracker.id, name: "Vendor tracker" }),
    ]);
  });

  test("flags truncation instead of inlining very long instructions", async () => {
    const project = await projectService.create({
      organizationId,
      userId,
      name: "verbose",
      description: null,
    });
    await projectService.setInstructions({
      id: project.id,
      organizationId,
      userId,
      content: "x".repeat(20_001),
    });

    const result = await executeArchestraTool(
      GET_TOOL_NAME,
      { project_id: project.id },
      baseContext,
    );

    expect(result.isError).toBe(false);
    const out = result.structuredContent as {
      instructions: string;
      instructions_truncated: boolean;
    };
    expect(out.instructions_truncated).toBe(true);
    expect(out.instructions).toHaveLength(20_000);
  });

  test("refuses a project the caller cannot access", async ({
    makeUser,
    makeMember,
  }) => {
    const { project } = await makeForeignProject(
      makeUser,
      makeMember,
      "off-limits",
      false,
    );

    const result = await executeArchestraTool(
      GET_TOOL_NAME,
      { project_id: project.id },
      baseContext,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain("Project not found");
  });
});

describe("project app link tools (link_app_to_project, unlink_app_from_project)", () => {
  let userId: string;
  let organizationId: string;
  let context: ArchestraContext;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    organizationId = (await makeOrganization()).id;
    userId = (await makeUser()).id;
    await makeMember(userId, organizationId, { role: "member" });
    const agent = await makeAgent({ organizationId });
    // No conversation: what an external MCP client on a gateway has.
    context = {
      agent: { id: agent.id, name: agent.name },
      userId,
      organizationId,
    };
  });

  const makeProject = (name: string) =>
    projectService.create({ organizationId, userId, name, description: null });

  const linkedAppIds = async (projectId: string) =>
    (
      await projectService.listApps({ id: projectId, organizationId, userId })
    ).map((a) => a.id);

  test("links and unlinks an app outside a chat", async ({ makeApp }) => {
    const project = await makeProject("linkable");
    const board = await makeApp({ organizationId, authorId: userId });

    const linked = await executeArchestraTool(
      LINK_TOOL_NAME,
      { project_id: project.id, app_id: board.id },
      context,
    );
    expect(linked.isError).toBe(false);
    expect(await linkedAppIds(project.id)).toEqual([board.id]);

    const unlinked = await executeArchestraTool(
      UNLINK_TOOL_NAME,
      { project_id: project.id, app_id: board.id },
      context,
    );
    expect(unlinked.isError).toBe(false);
    expect(await linkedAppIds(project.id)).toEqual([]);
  });

  test("refuses an app the caller cannot read", async ({
    makeApp,
    makeUser,
    makeMember,
  }) => {
    const project = await makeProject("guarded");
    const stranger = await makeUser();
    await makeMember(stranger.id, organizationId, { role: "member" });
    const theirs = await makeApp({
      organizationId,
      authorId: stranger.id,
      access: "personal",
    });

    const result = await executeArchestraTool(
      LINK_TOOL_NAME,
      { project_id: project.id, app_id: theirs.id },
      context,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain("App not found");
    expect(await linkedAppIds(project.id)).toEqual([]);
  });

  test("unlink needs app read, as the unlink route does", async ({
    makeApp,
    makeCustomRole,
    makeMember,
    makeUser,
  }) => {
    const project = await makeProject("app-read-gated");
    const board = await makeApp({ organizationId, authorId: userId });
    await projectService.linkApp({
      id: project.id,
      appId: board.id,
      organizationId,
      userId,
    });
    // Can see every project but holds no app permission.
    const role = await makeCustomRole(organizationId, {
      permission: { project: ["read", "update", "admin"] },
    });
    const projectOnly = await makeUser();
    await makeMember(projectOnly.id, organizationId, { role: role.role });

    const result = await executeArchestraTool(
      UNLINK_TOOL_NAME,
      { project_id: project.id, app_id: board.id },
      { ...context, userId: projectOnly.id },
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain("read apps");
    expect(await linkedAppIds(project.id)).toEqual([board.id]);
  });
});
