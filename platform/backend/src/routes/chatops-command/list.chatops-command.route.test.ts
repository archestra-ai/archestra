import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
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

describe("GET /api/chatops/commands", () => {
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

  test("lists an agent's commands, its own and each channel's, with the skill behind each", async () => {
    const skill = await makeSkill("pr-review");
    const binding = await makeBinding();
    await makeCommand("review", skill.id);
    await makeCommand("handoff", skill.id, binding.id);

    const response = await app.inject({
      method: "GET",
      url: `/api/chatops/commands?agentId=${agentId}`,
    });

    expect(response.statusCode).toBe(200);
    expect(
      response
        .json()
        .map((command: { name: string; channelBindingId: string | null }) => [
          command.name,
          command.channelBindingId,
        ]),
    ).toEqual([
      ["handoff", binding.id],
      ["review", null],
    ]);
    expect(response.json()[0].skillName).toBe("pr-review");
  });

  test("does not list another organization's commands", async ({
    makeOrganization,
  }) => {
    const skill = await makeSkill("pr-review");
    await makeCommand("review", skill.id);
    organizationId = (await makeOrganization()).id;

    const response = await app.inject({
      method: "GET",
      url: `/api/chatops/commands?agentId=${agentId}`,
    });

    expect(response.json()).toEqual([]);
  });
});
