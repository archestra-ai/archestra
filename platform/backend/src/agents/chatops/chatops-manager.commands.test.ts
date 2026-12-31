import { vi } from "vitest";
import * as a2aExecutor from "@/agents/a2a-executor";
import {
  AgentTeamModel,
  ChatOpsChannelBindingModel,
  ChatOpsCommandModel,
  SkillModel,
} from "@/models";
import {
  accessGrants,
  afterEach,
  describe,
  expect,
  type TestAccess,
  type TestFixtures,
  test,
} from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import type {
  ChatOpsProvider,
  ChatReplyOptions,
  IncomingChatMessage,
} from "@/types";
import type { ChatOpsParticipationMode } from "@/types/chatops-channel-binding";
import { ChatOpsManager } from "./chatops-manager";

/**
 * Commands and the commands-only mode are decided in the shared manager, so
 * every case runs for Slack and for MS Teams. Only the transport is faked: the
 * provider that would post the reply, and the executor that would call a model.
 */
describe.each(["slack", "ms-teams"] as const)(
  "channel commands (%s)",
  (providerId) => {
    setupTestCacheManager();
    afterEach(() => vi.restoreAllMocks());

    const slack = providerId === "slack";

    function fakeProvider(
      sendReply: (options: ChatReplyOptions) => Promise<string>,
    ): ChatOpsProvider {
      return {
        providerId,
        displayName: slack ? "Slack" : "Microsoft Teams",
        isConfigured: () => true,
        initialize: async () => {},
        cleanup: async () => {},
        validateWebhookRequest: async () => true,
        handleValidationChallenge: () => null,
        parseWebhookNotification: async () => null,
        sendReply,
        parseInteractivePayload: () => null,
        sendAgentSelectionCard: async () => {},
        getThreadHistory: async () => [],
        getUserEmail: async () => null,
        getChannelName: async () => null,
        getWorkspaceId: () => null,
        getWorkspaceName: () => null,
        hasMissingScopes: () => false,
        notifyMissingScopes: async () => {},
        downloadFiles: async () => [],
        discoverChannels: async () => null,
        addApprovalRequestForm: async () => {},
        updateApprovalRequest: async () => {},
      };
    }

    async function seedSkill(params: {
      organizationId: string;
      name: string;
      access?: TestAccess;
      authorId?: string | null;
    }) {
      const skill = await SkillModel.createWithFiles({
        skill: {
          organizationId: params.organizationId,
          authorId: params.authorId ?? null,
          name: params.name,
          description: `${params.name} description`,
          content: `Follow the ${params.name} steps.`,
          license: null,
          compatibility: null,
          sourceType: "manual",
        },
        files: [],
        ...accessGrants(params.access ?? "org"),
      });
      if (!skill) throw new Error("failed to seed skill");
      return skill;
    }

    type Fixtures = Pick<
      TestFixtures,
      | "makeUser"
      | "makeOrganization"
      | "makeMember"
      | "makeTeam"
      | "makeTeamMember"
      | "makeInternalAgent"
    >;

    /** A channel assigned to an agent the sender may use, in the given mode. */
    async function seedChannel(
      fixtures: Fixtures,
      participationMode: ChatOpsParticipationMode = "thread",
    ) {
      const user = await fixtures.makeUser({ email: "sender@example.com" });
      const org = await fixtures.makeOrganization();
      await fixtures.makeMember(user.id, org.id);
      const team = await fixtures.makeTeam(org.id, user.id);
      await fixtures.makeTeamMember(team.id, user.id);
      const agent = await fixtures.makeInternalAgent({
        organizationId: org.id,
      });
      await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
      const binding = await ChatOpsChannelBindingModel.create({
        organizationId: org.id,
        provider: providerId,
        channelId: "channel-1",
        workspaceId: "workspace-1",
        agentId: agent.id,
      });
      await ChatOpsChannelBindingModel.update(binding.id, {
        participationMode,
      });

      const execute = vi
        .spyOn(a2aExecutor, "executeA2AMessage")
        .mockResolvedValue({
          text: "Agent response",
          messageId: "response-id",
          finishReason: "stop",
          responseUiMessage: {
            id: "response-id",
            role: "assistant",
            parts: [{ type: "text", text: "Agent response" }],
          },
        });
      const replies: string[] = [];
      const provider = fakeProvider(async (options) => {
        replies.push(options.text);
        return "reply-id";
      });
      const manager = new ChatOpsManager();
      const say = (text: string) =>
        manager.processMessage({
          provider,
          message: {
            messageId: crypto.randomUUID(),
            channelId: "channel-1",
            workspaceId: "workspace-1",
            senderId: "sender-id",
            senderName: "Sender",
            senderEmail: user.email,
            text,
            rawText: `@Bot ${text}`,
            timestamp: new Date(),
            isThreadReply: false,
            metadata: { botMentioned: true, botName: "Ops Helper" },
          } satisfies IncomingChatMessage,
        });
      const addCommand = async (
        name: string,
        skillId: string,
        scope: "agent" | "channel" = "agent",
      ) => {
        const created = await ChatOpsCommandModel.create({
          organizationId: org.id,
          agentId: agent.id,
          channelBindingId: scope === "channel" ? binding.id : null,
          name,
          skillId,
          description: null,
          argumentHint: null,
        });
        if (!created) throw new Error("failed to seed command");
        return created;
      };
      /** Everything the model was given for the turn, as one string. */
      const modelInput = () => JSON.stringify(execute.mock.calls.at(-1));
      return {
        org,
        user,
        agent,
        execute,
        replies,
        say,
        addCommand,
        modelInput,
      };
    }

    test("a command runs its skill, with what follows it left in the sender's message", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const fixtures = {
        makeUser,
        makeOrganization,
        makeMember,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      };
      const channel = await seedChannel(fixtures);
      const skill = await seedSkill({
        organizationId: channel.org.id,
        name: "pr-review",
      });
      await channel.addCommand("review", skill.id);

      const result = await channel.say("Review https://example.com/pull/4");

      expect(result.success).toBe(true);
      expect(channel.execute).toHaveBeenCalledTimes(1);
      expect(channel.modelInput()).toContain(
        "The sender ran the `review` command.",
      );
      expect(channel.modelInput()).toContain("Follow the pr-review steps.");
      expect(channel.modelInput()).toContain("https://example.com/pull/4");
    });

    test("a first word that is no command here is an ordinary message", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const fixtures = {
        makeUser,
        makeOrganization,
        makeMember,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      };
      const channel = await seedChannel(fixtures);
      const skill = await seedSkill({
        organizationId: channel.org.id,
        name: "pr-review",
      });
      await channel.addCommand("review", skill.id);

      await channel.say("summarize the last incident");

      expect(channel.execute).toHaveBeenCalledTimes(1);
      expect(channel.modelInput()).not.toContain("The sender ran the");
      expect(channel.replies).not.toContainEqual(
        expect.stringContaining("Commands"),
      );
    });

    test("help lists the channel's commands without calling a model", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const fixtures = {
        makeUser,
        makeOrganization,
        makeMember,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      };
      const channel = await seedChannel(fixtures);
      const skill = await seedSkill({
        organizationId: channel.org.id,
        name: "pr-review",
      });
      await channel.addCommand("review", skill.id);

      const result = await channel.say("help");

      expect(channel.execute).not.toHaveBeenCalled();
      expect(result.agentResponse).toContain(
        slack ? "*Commands*" : "**Commands**",
      );
      expect(channel.replies).toEqual([
        expect.stringContaining("`review` — pr-review description"),
      ]);
      expect(channel.replies[0]).toContain("`@Ops Helper review`");
    });

    test("help is the agent's to answer where no commands are set up", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const fixtures = {
        makeUser,
        makeOrganization,
        makeMember,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      };
      const channel = await seedChannel(fixtures);

      await channel.say("help");

      expect(channel.execute).toHaveBeenCalledTimes(1);
    });

    test("a channel's own command replaces the agent's command of the same name", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const fixtures = {
        makeUser,
        makeOrganization,
        makeMember,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      };
      const channel = await seedChannel(fixtures);
      const general = await seedSkill({
        organizationId: channel.org.id,
        name: "pr-review",
      });
      const security = await seedSkill({
        organizationId: channel.org.id,
        name: "security-review",
      });
      await channel.addCommand("review", general.id);
      await channel.addCommand("review", security.id, "channel");

      await channel.say("review https://example.com/pull/4");

      expect(channel.modelInput()).toContain(
        "Follow the security-review steps.",
      );
      expect(channel.modelInput()).not.toContain("Follow the pr-review steps.");
    });

    test("a commands-only channel answers a non-command with its commands, without a model", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const fixtures = {
        makeUser,
        makeOrganization,
        makeMember,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      };
      const channel = await seedChannel(fixtures, "commands_only");
      const skill = await seedSkill({
        organizationId: channel.org.id,
        name: "pr-review",
      });
      await channel.addCommand("review", skill.id);

      await channel.say("how are you today?");

      expect(channel.execute).not.toHaveBeenCalled();
      expect(channel.replies).toEqual([
        expect.stringContaining("I only answer commands in this channel."),
      ]);
      expect(channel.replies[0]).toContain("`review`");
    });

    test("a commands-only channel still runs a command", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const fixtures = {
        makeUser,
        makeOrganization,
        makeMember,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      };
      const channel = await seedChannel(fixtures, "commands_only");
      const skill = await seedSkill({
        organizationId: channel.org.id,
        name: "pr-review",
      });
      await channel.addCommand("review", skill.id);

      await channel.say("review https://example.com/pull/4");

      expect(channel.execute).toHaveBeenCalledTimes(1);
      expect(channel.modelInput()).toContain("Follow the pr-review steps.");
    });

    test("a commands-only channel with no commands says so", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const fixtures = {
        makeUser,
        makeOrganization,
        makeMember,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      };
      const channel = await seedChannel(fixtures, "commands_only");

      await channel.say("review this");

      expect(channel.execute).not.toHaveBeenCalled();
      expect(channel.replies).toEqual([
        expect.stringContaining("No commands are set up for this channel yet."),
      ]);
    });

    test("a command whose skill the sender cannot use is refused, without a model", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    }) => {
      const fixtures = {
        makeUser,
        makeOrganization,
        makeMember,
        makeTeam,
        makeTeamMember,
        makeInternalAgent,
      };
      const channel = await seedChannel(fixtures);
      const author = await fixtures.makeUser();
      // Personal to someone else: the command exists, the sender has no access.
      const skill = await seedSkill({
        organizationId: channel.org.id,
        name: "private-review",
        access: "personal",
        authorId: author.id,
      });
      await channel.addCommand("review", skill.id);

      const result = await channel.say("review https://example.com/pull/4");

      expect(channel.execute).not.toHaveBeenCalled();
      expect(result.agentResponse).toContain("the skill behind `review`");
      expect(channel.replies).toHaveLength(1);
      expect(channel.replies[0]).not.toContain("Follow the private-review");
    });
  },
);
