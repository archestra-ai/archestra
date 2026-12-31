import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import { ChatOpsCommandModel, SkillModel } from "@/models";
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

describe("PATCH /api/chatops/commands/:id", () => {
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

  const patch = (id: string, payload: Record<string, unknown>) =>
    app.inject({
      method: "PATCH",
      url: `/api/chatops/commands/${id}`,
      payload,
    });

  test("points a command at another skill and audits the change", async () => {
    const first = await makeSkill("pr-review");
    const second = await makeSkill("security-review");
    const command = await makeCommand("review", first.id);

    const response = await patch(command.id, {
      skillId: second.id,
      argumentHint: "<PR URL>",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      name: "review",
      skillName: "security-review",
      argumentHint: "<PR URL>",
    });
    const [audit] = await audits(command.id);
    expect(audit).toMatchObject({
      action: "chatOpsCommand.updated",
      before: { skillId: first.id },
      after: { skillId: second.id },
    });
  });

  test("refuses a rename onto a name already used in the same place", async () => {
    const skill = await makeSkill("pr-review");
    await makeCommand("review", skill.id);
    const other = await makeCommand("check", skill.id);

    expect((await patch(other.id, { name: "review" })).statusCode).toBe(409);
    expect((await patch(other.id, { name: "help" })).statusCode).toBe(400);
    expect((await patch(other.id, { name: "verify" })).statusCode).toBe(200);
  });

  test("refuses a skill its author cannot use", async ({ makeUser }) => {
    const skill = await makeSkill("pr-review");
    const command = await makeCommand("review", skill.id);
    const author = await makeUser();
    const personal = await makeSkill("private-review", "personal", author.id);
    user = await makeUser();

    const response = await patch(command.id, { skillId: personal.id });

    expect(response.statusCode).toBe(404);
  });

  test("does not find another organization's command", async ({
    makeOrganization,
  }) => {
    const skill = await makeSkill("pr-review");
    const command = await makeCommand("review", skill.id);
    organizationId = (await makeOrganization()).id;

    expect((await patch(command.id, { name: "verify" })).statusCode).toBe(404);
  });
});
