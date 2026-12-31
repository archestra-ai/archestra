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

describe("POST /api/chatops/commands", () => {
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

  const create = (payload: Record<string, unknown>) =>
    app.inject({ method: "POST", url: "/api/chatops/commands", payload });

  test("maps a command to a skill for every channel the agent answers in, and audits it", async () => {
    const skill = await makeSkill("pr-review");

    const response = await create({
      agentId,
      name: "review",
      skillId: skill.id,
      argumentHint: "<PR URL>",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      agentId,
      channelBindingId: null,
      name: "review",
      argumentHint: "<PR URL>",
      skillName: "pr-review",
      skillDescription: "pr-review description",
    });
    const [audit] = await audits(response.json().id);
    expect(audit).toMatchObject({
      action: "chatOpsCommand.created",
      before: null,
      after: { name: "review", skillId: skill.id },
    });
  });

  test("a channel may define its own command under a name the agent already uses", async () => {
    const skill = await makeSkill("pr-review");
    const binding = await makeBinding();
    await makeCommand("review", skill.id);

    const response = await create({
      agentId,
      channelBindingId: binding.id,
      name: "review",
      skillId: skill.id,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().channelBindingId).toBe(binding.id);
  });

  test("refuses a second command of the same name in the same place", async () => {
    const skill = await makeSkill("pr-review");
    await makeCommand("review", skill.id);

    const response = await create({
      agentId,
      name: "review",
      skillId: skill.id,
    });

    expect(response.statusCode).toBe(409);
  });

  test("stores a name in lower case, as it is matched", async () => {
    const skill = await makeSkill("pr-review");

    const response = await create({
      agentId,
      name: " Review ",
      skillId: skill.id,
    });

    expect(response.json().name).toBe("review");
  });

  test.each(["help", "mute", "HELP", "two words", "-dash", "a".repeat(33)])(
    "refuses the name %j",
    async (name) => {
      const skill = await makeSkill("pr-review");

      const response = await create({ agentId, name, skillId: skill.id });

      expect(response.statusCode).toBe(400);
    },
  );

  test("refuses a skill its author cannot use", async ({ makeUser }) => {
    const author = await makeUser();
    const skill = await makeSkill("private-review", "personal", author.id);
    // An org admin reaches every skill; a command's author must be able to use it.
    user = await makeUser();

    const response = await create({
      agentId,
      name: "review",
      skillId: skill.id,
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().error.message).toBe("Skill not found");
  });

  test("refuses an agent, a channel or a skill of another organization", async ({
    makeOrganization,
    makeInternalAgent,
  }) => {
    const other = await makeOrganization();
    const skill = await makeSkill("pr-review");
    const base = { agentId, name: "review", skillId: skill.id };
    const otherAgent = await makeInternalAgent({ organizationId: other.id });
    const otherBinding = await makeBinding(other.id);
    const otherSkill = await makeSkill("theirs", "org", null, other.id);

    expect((await create({ ...base, agentId: otherAgent.id })).statusCode).toBe(
      404,
    );
    expect(
      (await create({ ...base, channelBindingId: otherBinding.id })).statusCode,
    ).toBe(404);
    expect((await create({ ...base, skillId: otherSkill.id })).statusCode).toBe(
      404,
    );
  });
});
