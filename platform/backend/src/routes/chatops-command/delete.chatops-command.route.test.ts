import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import {
  ChatOpsChannelBindingModel,
  ChatOpsCommandModel,
  SkillModel,
} from "@/models";
import {
  accessGrants,
  afterEach,
  beforeEach,
  describe,
  expect,
  type TestAccess,
  test,
} from "@/test";
import type { User } from "@/types";
import chatopsCommandRoutes from "./chatops-command.routes";

describe("DELETE /api/chatops/commands/:id", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;
  let agentId: string;

  beforeEach(
    async ({ makeOrganization, makeUser, makeMember, makeInternalAgent }) => {
      organizationId = (await makeOrganization()).id;
      user = await makeUser();
      await makeMember(user.id, organizationId, { role: "admin" });
      agentId = (await makeInternalAgent({ organizationId })).id;

      app = createFastifyInstance();
      app.addHook("onRequest", async (request) => {
        Object.assign(request, { user, organizationId });
      });
      registerAuditLogHook(app);
      await app.register(chatopsCommandRoutes);
    },
  );

  afterEach(async () => {
    await app.close();
  });

  async function makeSkill(
    name: string,
    access: TestAccess = "org",
    authorId: string | null = null,
    inOrganization = organizationId,
  ) {
    const skill = await SkillModel.createWithFiles({
      skill: {
        organizationId: inOrganization,
        authorId,
        name,
        description: `${name} description`,
        content: `Follow the ${name} steps.`,
        license: null,
        compatibility: null,
        sourceType: "manual",
      },
      files: [],
      ...accessGrants(access),
    });
    if (!skill) throw new Error("failed to seed skill");
    return skill;
  }

  function makeBinding(inOrganization = organizationId) {
    return ChatOpsChannelBindingModel.create({
      organizationId: inOrganization,
      provider: "slack",
      channelId: `C${crypto.randomUUID().slice(0, 10)}`,
      workspaceId: "T1",
      agentId: null,
    });
  }

  async function makeCommand(
    name: string,
    skillId: string,
    channelBindingId: string | null = null,
  ) {
    const command = await ChatOpsCommandModel.create({
      organizationId,
      agentId,
      channelBindingId,
      name,
      skillId,
      description: null,
      argumentHint: null,
    });
    if (!command) throw new Error("failed to seed command");
    return command;
  }

  function audits(resourceId: string) {
    return db
      .select()
      .from(schema.auditLogsTable)
      .where(eq(schema.auditLogsTable.resourceId, resourceId));
  }

  const remove = (id: string) =>
    app.inject({ method: "DELETE", url: `/api/chatops/commands/${id}` });

  test("deletes a command and audits it", async () => {
    const skill = await makeSkill("pr-review");
    const command = await makeCommand("review", skill.id);

    const response = await remove(command.id);

    expect(response.statusCode).toBe(200);
    expect(
      await ChatOpsCommandModel.findByIdAndOrganization(
        command.id,
        organizationId,
      ),
    ).toBeNull();
    const [audit] = await audits(command.id);
    expect(audit).toMatchObject({
      action: "chatOpsCommand.deleted",
      before: { name: "review" },
      after: null,
    });
  });

  test("does not delete another organization's command", async ({
    makeOrganization,
  }) => {
    const skill = await makeSkill("pr-review");
    const command = await makeCommand("review", skill.id);
    const own = organizationId;
    organizationId = (await makeOrganization()).id;

    expect((await remove(command.id)).statusCode).toBe(404);
    expect(
      await ChatOpsCommandModel.findByIdAndOrganization(command.id, own),
    ).not.toBeNull();
  });

  test("a command goes with its skill, its channel and its agent", async () => {
    const skill = await makeSkill("pr-review");
    const binding = await makeBinding();
    const scoped = await makeCommand("review", skill.id, binding.id);

    await ChatOpsChannelBindingModel.deleteByIdAndOrganization(
      binding.id,
      organizationId,
    );

    expect(
      await ChatOpsCommandModel.findByIdAndOrganization(
        scoped.id,
        organizationId,
      ),
    ).toBeNull();
  });
});
