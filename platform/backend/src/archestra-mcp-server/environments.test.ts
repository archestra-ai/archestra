import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import config from "@/config";
import AuditLogModel from "@/models/audit-log";
import EnvironmentModel from "@/models/environment";
import { createEnvironment } from "@/services/environments/environment";
import { beforeEach, describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const toolName = (shortName: string) =>
  `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${shortName}`;

const text = (result: { content: unknown[] }) =>
  (result.content[0] as { text: string }).text;

describe("environment tools", () => {
  let organizationId: string;
  let adminContext: ArchestraContext;
  let memberContext: ArchestraContext;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    const org = await makeOrganization();
    organizationId = org.id;
    const admin = await makeUser();
    const member = await makeUser();
    await makeMember(admin.id, org.id, { role: "admin" });
    await makeMember(member.id, org.id, { role: "member" });
    const agent = await makeAgent({ organizationId: org.id });
    const base = {
      agent: { id: agent.id, name: agent.name },
      organizationId: org.id,
    };
    adminContext = { ...base, userId: admin.id };
    memberContext = { ...base, userId: member.id };
  });

  const call = (
    tool: string,
    args: Record<string, unknown>,
    context: ArchestraContext = adminContext,
  ) => executeArchestraTool(toolName(tool), args, context);

  test("an environment's node pool is set and refused through the tools as the API does", async () => {
    config.orchestrator.kubernetes.nodePlacements = [
      {
        name: "untrusted",
        nodeSelector: { pool: "untrusted" },
        allowPrivileged: false,
      },
    ];
    const created = await call("create_environment", {
      name: "Public",
      placement: "untrusted",
    });
    expect(created.isError, text(created)).toBe(false);
    const { id } = created.structuredContent as { id: string };
    expect(
      (await call("list_environments", {})).structuredContent,
    ).toMatchObject({ environments: [{ id, placement: "untrusted" }] });

    const refused = await call("update_environment", {
      id,
      placement: "elsewhere",
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/"elsewhere".*untrusted/);
    expect(
      (await call("create_environment", { name: "Other", placement: "nope" }))
        .isError,
    ).toBe(true);

    const cleared = await call("update_environment", { id, placement: null });
    expect(cleared.structuredContent).toMatchObject({ placement: null });
  });

  test("an admin creates, reads, changes and deletes an environment", async () => {
    const created = await call("create_environment", {
      name: "Staging",
      description: "Pre-production",
    });
    expect(created.isError, text(created)).toBe(false);
    const id = (created.structuredContent as { id: string }).id;

    expect(
      (await call("get_environment", { id })).structuredContent,
    ).toMatchObject({ id, name: "Staging", labels: [] });
    expect(
      (await call("list_environments", {})).structuredContent,
    ).toMatchObject({ environments: [{ id, assignedCatalogCount: 0 }] });

    const updated = await call("update_environment", {
      id,
      description: null,
    });
    expect(updated.structuredContent).toMatchObject({
      name: "Staging",
      description: null,
    });

    expect((await call("delete_environment", { id })).isError).toBe(false);
    expect(
      await EnvironmentModel.findByIdForOrganization(id, organizationId),
    ).toBeNull();
  });

  test("a taken name and an environment of another organization are refused", async ({
    makeOrganization,
  }) => {
    await call("create_environment", { name: "Staging" });
    const foreign = await createEnvironment({
      organizationId: (await makeOrganization()).id,
      data: { name: "Foreign" },
    });

    const duplicate = await call("create_environment", { name: "Staging" });
    const read = await call("get_environment", { id: foreign.id });
    const removed = await call("delete_environment", { id: foreign.id });

    expect(duplicate.isError).toBe(true);
    expect(text(read)).toContain("Environment not found");
    expect(text(removed)).toContain("Environment not found");
  });

  test("a member changes no environment", async () => {
    const id = (
      (await call("create_environment", { name: "Staging" }))
        .structuredContent as { id: string }
    ).id;

    for (const [tool, args] of [
      ["create_environment", { name: "Mine" }],
      ["update_environment", { id, name: "Renamed" }],
      ["delete_environment", { id }],
    ] as const) {
      expect((await call(tool, args, memberContext)).isError, tool).toBe(true);
    }
    expect(
      (await EnvironmentModel.findByIdForOrganization(id, organizationId))
        ?.name,
    ).toBe("Staging");
  });

  test("lists dependents and moves them before deleting through the tool", async ({
    makeInternalMcpCatalog,
  }) => {
    const source = await EnvironmentModel.create({
      organizationId,
      name: "Retiring",
    });
    const target = await EnvironmentModel.create({
      organizationId,
      name: "Keep",
    });
    const item = await makeInternalMcpCatalog({
      organizationId,
      environmentId: source.id,
      name: "Example tools",
    });
    const listed = await call("get_environment", { id: source.id });
    expect(listed.structuredContent).toMatchObject({
      dependents: [{ id: item.id, name: "Example tools", canReassign: true }],
    });
    expect(
      (
        await call("delete_environment", {
          id: source.id,
          targetEnvironmentId: source.id,
        })
      ).isError,
    ).toBe(true);
    const deleted = await call("delete_environment", {
      id: source.id,
      targetEnvironmentId: target.id,
    });
    expect(deleted.isError, text(deleted)).toBe(false);
    expect(await EnvironmentModel.findById(source.id)).toBeNull();
    expect(
      await EnvironmentModel.listAssignedCatalogItems(target.id),
    ).toMatchObject([{ id: item.id, name: "Example tools" }]);
    const { data: audits } = await AuditLogModel.findPaginated({
      organizationId,
      limit: 50,
      offset: 0,
    });
    expect(audits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "environment.deleted",
          resourceId: source.id,
          outcome: "success",
        }),
        expect.objectContaining({
          action: "internalMcpCatalog.updated",
          resourceId: item.id,
          before: { environmentId: source.id },
          after: { environmentId: target.id },
        }),
      ]),
    );
  });
});
