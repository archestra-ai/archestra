import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import AuditLogModel from "@/models/audit-log";
import { beforeEach, describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const toolName = (shortName: string) =>
  `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${shortName}`;

type Events = { events: { id: string; actorId: string }[] };

describe("audit log tools", () => {
  let adminContext: ArchestraContext;
  let readerContext: ArchestraContext;
  let memberContext: ArchestraContext;
  let adminEventId: string;
  let readerEventId: string;

  beforeEach(
    async ({
      makeAgent,
      makeUser,
      makeOrganization,
      makeMember,
      makeCustomRole,
    }) => {
      const org = await makeOrganization();
      const admin = await makeUser();
      const reader = await makeUser();
      const member = await makeUser();
      const ownActionsOnly = await makeCustomRole(org.id, {
        permission: { auditLog: ["read"] },
      });
      await makeMember(admin.id, org.id, { role: "admin" });
      await makeMember(reader.id, org.id, { role: ownActionsOnly.role });
      await makeMember(member.id, org.id, { role: "member" });
      const agent = await makeAgent({ organizationId: org.id });
      const base = {
        agent: { id: agent.id, name: agent.name },
        organizationId: org.id,
      };
      adminContext = { ...base, userId: admin.id };
      readerContext = { ...base, userId: reader.id };
      memberContext = { ...base, userId: member.id };

      const record = (actorId: string) =>
        AuditLogModel.create({
          organizationId: org.id,
          actorId,
          actorType: "user",
          actorName: null,
          actorEmail: null,
          action: "agent.updated",
          outcome: "success",
          occurredAt: new Date(),
          resourceType: "agent",
          resourceId: agent.id,
          before: { name: "old" },
          after: { name: "new" },
        });
      adminEventId = (await record(admin.id)).id;
      readerEventId = (await record(reader.id)).id;
    },
  );

  const list = async (context: ArchestraContext) =>
    (
      (
        await executeArchestraTool(
          toolName("list_audit_logs"),
          { resource_type: "agent" },
          context,
        )
      ).structuredContent as Events
    ).events.map((event) => event.id);

  test("an admin sees every actor's events, and one event with its before and after", async () => {
    expect((await list(adminContext)).sort()).toEqual(
      [adminEventId, readerEventId].sort(),
    );

    const event = await executeArchestraTool(
      toolName("get_audit_log"),
      { id: readerEventId },
      adminContext,
    );
    expect(event.structuredContent).toMatchObject({
      id: readerEventId,
      action: "agent.updated",
      before: { name: "old" },
      after: { name: "new" },
    });
  });

  test("a caller without auditLog:admin sees their own events only", async () => {
    expect(await list(readerContext)).toEqual([readerEventId]);

    const filtered = await executeArchestraTool(
      toolName("list_audit_logs"),
      { actor_id: adminContext.userId },
      readerContext,
    );
    expect(
      (filtered.structuredContent as Events).events.map((event) => event.id),
    ).toEqual([readerEventId]);

    const other = await executeArchestraTool(
      toolName("get_audit_log"),
      { id: adminEventId },
      readerContext,
    );
    expect(other.isError).toBe(true);
    expect((other.content[0] as { text: string }).text).toContain("not found");

    const own = await executeArchestraTool(
      toolName("get_audit_log"),
      { id: readerEventId },
      readerContext,
    );
    expect(own.isError).toBe(false);
  });

  test("get_audit_log leaves out the secret ids a stored snapshot carries", async () => {
    const event = await AuditLogModel.create({
      organizationId: adminContext.organizationId as string,
      actorId: adminContext.userId as string,
      actorType: "user",
      actorName: null,
      actorEmail: null,
      action: "internalMcpCatalog.updated",
      outcome: "success",
      occurredAt: new Date(),
      resourceType: "internalMcpCatalog",
      resourceId: "00000000-0000-4000-8000-000000000001",
      before: {
        name: "server",
        credentialReferences: { oauth: "secret-a", local: "secret-b" },
        nested: [{ clientSecretId: "secret-c", kept: true }],
      },
      after: { name: "server", runtimeCredentialRevision: "secret-d" },
    });

    const result = await executeArchestraTool(
      toolName("get_audit_log"),
      { id: event.id },
      adminContext,
    );

    expect(result.isError).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/secret-[abcd]/);
    expect(result.structuredContent).toMatchObject({
      before: { name: "server", nested: [{ kept: true }] },
      after: { name: "server" },
    });
  });

  test("a member without auditLog:read is refused", async () => {
    for (const [tool, args] of [
      ["list_audit_logs", {}],
      ["get_audit_log", { id: adminEventId }],
    ] as const) {
      const result = await executeArchestraTool(
        toolName(tool),
        args,
        memberContext,
      );
      expect(result.isError, tool).toBe(true);
    }
  });
});
