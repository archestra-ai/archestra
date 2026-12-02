import {
  BUILT_IN_AGENT_IDS,
  ChatErrorCode,
  CLAUDE_CLIENT_FILTER,
  CLAUDE_CLIENT_ID,
  CLAUDE_CODE_CLIENT_ID,
  CLAUDE_DESKTOP_CLIENT_ID,
  CLAUDE_METADATA_SESSION_SOURCE,
  CODEX_CLIENT_FILTER,
  CODEX_CLIENT_ID,
  COPILOT_CLI_CLIENT_ID,
} from "@archestra/shared";
import { eq, inArray, type SQL } from "drizzle-orm";
import db, { schema } from "@/database";
import { accessGrants, beforeEach, describe, expect, test } from "@/test";
import type {
  InsertInteraction,
  InteractionResponse,
  LimitEntityType,
} from "@/types";
import { SelectInteractionSchema } from "@/types";
import { drainBackgroundWork } from "@/utils/background-work";
import AgentModel from "./agent";
import AgentTeamModel from "./agent-team";
import ConversationModel from "./conversation";
import ConversationChatErrorModel from "./conversation-chat-error";
import EnvironmentModel from "./environment";
import InteractionModel from "./interaction";
import InteractionDeltaManager from "./interaction-delta-manager";
import LimitModel from "./limit";
import TeamModel from "./team";

describe("InteractionModel", () => {
  let profileId: string;

  beforeEach(async ({ makeAgent }) => {
    // Create test profile
    const agent = await makeAgent();
    profileId = agent.id;
  });

  describe("create", () => {
    test("can create an interaction", async () => {
      const interaction = await InteractionModel.create({
        profileId,
        request: {
          model: "gpt-4",
          messages: [{ role: "user", content: "Hello" }],
        },
        response: {
          id: "test-response",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Hi there",
                refusal: null,
              },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
        },
        type: "openai:chatCompletions",
      });

      expect(interaction).toBeDefined();
      expect(interaction.id).toBeDefined();
      expect(interaction.profileId).toBe(profileId);
      expect(interaction.request).toBeDefined();
      expect(interaction.response).toBeDefined();
    });

    test("snapshots the agent's environment and keeps it stable across reassignment", async ({
      makeAgent,
      makeOrganization,
    }) => {
      const org = await makeOrganization();
      const envA = await EnvironmentModel.create({
        organizationId: org.id,
        name: "production",
      });
      const envB = await EnvironmentModel.create({
        organizationId: org.id,
        name: "staging",
      });
      const agent = await makeAgent({
        organizationId: org.id,
        environmentId: envA.id,
      });

      const baseInteraction = {
        request: {
          model: "gpt-4o",
          messages: [{ role: "user" as const, content: "Hello" }],
        },
        response: {
          id: "r",
          object: "chat.completion",
          created: 1,
          model: "gpt-4o",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant" as const,
                content: "Hi",
                refusal: null,
              },
              finish_reason: "stop" as const,
              logprobs: null,
            },
          ],
        },
        type: "openai:chatCompletions" as const,
      };

      const first = await InteractionModel.create({
        profileId: agent.id,
        ...baseInteraction,
      });
      expect(first.environmentId).toBe(envA.id);

      // Reassigning the agent must not retroactively change the snapshot.
      await AgentModel.update(agent.id, { environmentId: envB.id });

      const second = await InteractionModel.create({
        profileId: agent.id,
        ...baseInteraction,
      });
      expect(second.environmentId).toBe(envB.id);

      const refetchedFirst = await InteractionModel.findById(first.id);
      expect(refetchedFirst?.environmentId).toBe(envA.id);
    });

    test("returns chat errors for chat conversation sessions", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeAgent,
    }) => {
      const user = await makeUser();
      const org = await makeOrganization();
      await makeMember(user.id, org.id);
      const agent = await makeAgent({ organizationId: org.id });
      const conversation = await ConversationModel.create({
        userId: user.id,
        organizationId: org.id,
        agentId: agent.id,
      });
      await ConversationChatErrorModel.create({
        conversationId: conversation.id,
        error: {
          code: ChatErrorCode.ServerError,
          message: "Provider failed.",
          isRetryable: true,
        },
      });
      const interaction = await InteractionModel.create({
        profileId: agent.id,
        sessionId: conversation.id,
        request: {
          model: "gpt-4",
          messages: [{ role: "user", content: "Hello" }],
        },
        response: {
          id: "test-response",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Hi there",
                refusal: null,
              },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
        },
        type: "openai:chatCompletions",
      });

      const found = await InteractionModel.findById(interaction.id);

      expect(found?.chatErrors?.map((chatError) => chatError.error)).toEqual([
        {
          code: ChatErrorCode.ServerError,
          message: "Provider failed.",
          isRetryable: true,
        },
      ]);
    });

    test("can create and serialize an Azure interaction", async () => {
      const interaction = await InteractionModel.create({
        profileId,
        request: {
          model: "gpt-4o",
          messages: [{ role: "user", content: "Hello Azure" }],
        },
        response: {
          id: "azure-response",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4o",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Hi from Azure",
                refusal: null,
              },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
          },
        },
        type: "azure:chatCompletions",
      });

      const parsed = SelectInteractionSchema.safeParse(interaction);
      expect(parsed.success).toBe(true);
    });

    test("round-trips a responses/compact response stored as openai:responses", async () => {
      // The compact endpoint's native response (object "response.compaction")
      // is logged under the openai:responses interaction type. Reading it back
      // must not coerce it to the malformed sentinel.
      const compactedResponse = {
        id: "resp_compact_test",
        object: "response.compaction" as const,
        created_at: 1720000000,
        output: [
          {
            id: "cmp_1",
            type: "compaction",
            encrypted_content: "cipher-text",
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      };

      const interaction = await InteractionModel.create({
        profileId,
        request: {
          model: "gpt-5.1",
          input: [{ role: "user", content: "Compact this" }],
        },
        response: compactedResponse,
        type: "openai:responses",
      });

      const found = await InteractionModel.findById(interaction.id);
      expect(found?.response).toEqual(compactedResponse);

      const parsed = SelectInteractionSchema.safeParse(found);
      expect(parsed.success).toBe(true);
    });
  });

  describe("record", () => {
    test("stores the same row create would, for users and non-users", async ({
      makeUser,
    }) => {
      const user = await makeUser();
      const request = {
        model: "gpt-4",
        messages: [{ role: "user" as const, content: "Hello \u0000 there" }],
      };
      const ids = [crypto.randomUUID(), crypto.randomUUID()];
      await InteractionModel.record({
        id: ids[0],
        profileId,
        userId: user.id,
        request,
        response: {
          id: "r",
          object: "chat.completion",
          created: 0,
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
        model: "gpt-4",
        inputTokens: 3,
        outputTokens: 5,
      });
      await InteractionModel.record({
        id: ids[1],
        profileId,
        request,
        response: {
          id: "r",
          object: "chat.completion",
          created: 0,
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const [withUser, withoutUser] = await Promise.all(
        ids.map((id) => InteractionModel.findById(id)),
      );
      expect(withUser).toMatchObject({
        userId: user.id,
        profileId,
        inputTokens: 3,
        outputTokens: 5,
        request: { messages: [{ content: "Hello  there" }] },
      });
      expect(withoutUser).toMatchObject({ userId: null, profileId });
      // Sanitizing copies only what it changes; the caller's payload is intact.
      expect(request.messages[0].content).toBe("Hello \u0000 there");
    });
  });

  describe("create - null byte sanitization", () => {
    test("strips null bytes from JSONB fields to avoid PostgreSQL rejection", async () => {
      // PostgreSQL JSONB rejects \u0000 (null byte) Unicode escape sequences.
      // These can appear in LLM responses, e.g. Gemini's thoughtSignature fields.
      const interaction = await InteractionModel.create({
        profileId,
        request: {
          model: "gpt-4",
          messages: [
            { role: "user", content: "Hello \u0000 world \u0000 test" },
          ],
        },
        response: {
          id: "test-nullbytes",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Response \u0000 with \u0000 null bytes",
                refusal: null,
              },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
        },
        type: "openai:chatCompletions",
      });

      expect(interaction).toBeDefined();
      expect(interaction.id).toBeDefined();

      // Verify the null bytes were stripped by reading back from DB
      const found = await InteractionModel.findById(interaction.id);
      expect(found).not.toBeNull();

      const response = found?.response as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      expect(response?.choices?.[0]?.message?.content).toBe(
        "Response  with  null bytes",
      );

      const request = found?.request as {
        messages?: Array<{ content?: string }>;
      };
      expect(request?.messages?.[0]?.content).toBe("Hello  world  test");
    });

    test("repairs unpaired surrogates so the row is stored, not lost", async () => {
      // JSONB is UTF-8 and half a surrogate pair has no encoding in it, so an
      // insert carrying one fails and the whole interaction row is lost — the
      // very record an operator would use to debug the failure. A completion cut
      // mid-character is enough to produce one.
      const interaction = await InteractionModel.create({
        profileId,
        request: {
          model: "gpt-4",
          messages: [{ role: "user", content: "edit the dashboard" }],
        },
        response: {
          id: "test-surrogate",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "tabBtn('inc', '\uD83D",
                refusal: null,
              },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
        },
        type: "openai:chatCompletions",
      });

      const found = await InteractionModel.findById(interaction.id);
      expect(found).not.toBeNull();
      const response = found?.response as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = response?.choices?.[0]?.message?.content ?? "";
      expect(content).toContain("tabBtn");
      expect(content).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );
    });

    test("throws FK violation when profileId does not exist", async () => {
      await expect(
        InteractionModel.create({
          profileId: "00000000-0000-0000-0000-000000000000",
          request: {
            model: "gpt-4",
            messages: [{ role: "user", content: "Hello" }],
          },
          response: {
            id: "test-response",
            object: "chat.completion",
            created: Date.now(),
            model: "gpt-4",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: "Hi",
                  refusal: null,
                },
                finish_reason: "stop",
                logprobs: null,
              },
            ],
          },
          type: "openai:chatCompletions",
        }),
      ).rejects.toThrow();
    });

    test("handles data without null bytes unchanged", async () => {
      const interaction = await InteractionModel.create({
        profileId,
        request: {
          model: "gpt-4",
          messages: [
            { role: "user", content: "Normal text without null bytes" },
          ],
        },
        response: {
          id: "test-response",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Normal response",
                refusal: null,
              },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
        },
        type: "openai:chatCompletions",
      });

      const found = await InteractionModel.findById(interaction.id);
      const request = found?.request as {
        messages?: Array<{ content?: string }>;
      };
      expect(request?.messages?.[0]?.content).toBe(
        "Normal text without null bytes",
      );
    });
  });

  describe("findById", () => {
    test("returns interaction by id", async () => {
      const created = await InteractionModel.create({
        profileId,
        request: {
          model: "gpt-4",
          messages: [{ role: "user", content: "Test message" }],
        },
        response: {
          id: "test-response",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Test response",
                refusal: null,
              },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
        },
        type: "openai:chatCompletions",
      });

      const found = await InteractionModel.findById(created.id);
      expect(found).toBeDefined();
      expect(found?.id).toBe(created.id);
    });

    test("returns null for non-existent id", async () => {
      const found = await InteractionModel.findById(
        "00000000-0000-0000-0000-000000000000",
      );
      expect(found).toBeNull();
    });
  });

  describe("getAllInteractionsForProfile", () => {
    test("returns all interactions for a specific agent", async ({
      makeAgent,
    }) => {
      // Create another agent
      const otherAgent = await makeAgent({
        name: "Other Agent",
      });

      // Create interactions for both agents
      await InteractionModel.create({
        profileId,
        request: {
          model: "gpt-4",
          messages: [{ role: "user", content: "Agent 1 message" }],
        },
        response: {
          id: "response-1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Agent 1 response",
                refusal: null,
              },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
        },
        type: "openai:chatCompletions",
      });

      await InteractionModel.create({
        profileId: otherAgent.id,
        request: {
          model: "gpt-4",
          messages: [{ role: "user", content: "Agent 2 message" }],
        },
        response: {
          id: "response-2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Agent 2 response",
                refusal: null,
              },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
        },
        type: "openai:chatCompletions",
      });

      const agentInteractions =
        await InteractionModel.getAllInteractionsForProfile(profileId);
      expect(agentInteractions).toHaveLength(1);
      expect(agentInteractions[0].profileId).toBe(profileId);
    });
  });

  describe("Access Control", () => {
    test("admin can see all interactions", async ({ makeAdmin, makeAgent }) => {
      const admin = await makeAdmin();

      const agent1 = await makeAgent({
        name: "Agent 1",
      });
      const agent2 = await makeAgent({
        name: "Agent 2",
      });

      await InteractionModel.create({
        profileId: agent1.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await InteractionModel.create({
        profileId: agent2.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const interactions = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
      );
      expect(interactions.data).toHaveLength(2);
    });

    test("member only sees interactions for accessible profiles", async ({
      makeUser,
      makeAdmin,
      makeOrganization,
      makeMember,
      makeTeam,
      makeAgent,
    }) => {
      const user1 = await makeUser();
      const user2 = await makeUser();
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });
      await makeMember(user2.id, org.id);
      await makeMember(user1.id, org.id);

      // Create teams and add users
      const team1 = await makeTeam(org.id, admin.id, { name: "Team 1" });
      await TeamModel.addMember(team1.id, user1.id);

      const team2 = await makeTeam(org.id, admin.id, { name: "Team 2" });
      await TeamModel.addMember(team2.id, user2.id);

      // Create agents with team assignments
      const agent1 = await makeAgent({
        organizationId: org.id,
        name: "Agent 1",
        access: { teams: [team1.id] },
      });
      const agent2 = await makeAgent({
        organizationId: org.id,
        name: "Agent 2",
        access: { teams: [team2.id] },
      });

      await InteractionModel.create({
        profileId: agent1.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await InteractionModel.create({
        profileId: agent2.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const interactions = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        user1.id,
        false,
      );
      expect(interactions.data).toHaveLength(1);
      expect(interactions.data[0].profileId).toBe(agent1.id);
    });

    test("member with no access sees only org-wide agent interactions", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeAgent,
    }) => {
      const user = await makeUser();
      const organization = await makeOrganization();
      await makeMember(user.id, organization.id);

      // Teamless agent is org-wide, visible to all members
      const agent1 = await makeAgent({
        organizationId: organization.id,
        name: "Agent 1",
      });

      await InteractionModel.create({
        profileId: agent1.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const interactions = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        user.id,
        false,
      );
      // Org-wide agents are visible to all members
      expect(interactions.data).toHaveLength(1);
      expect(interactions.data[0].profileId).toBe(agent1.id);
    });

    test("findById returns interaction for admin", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();

      const agent = await makeAgent({
        name: "Test Agent",
      });

      const interaction = await InteractionModel.create({
        profileId: agent.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const found = await InteractionModel.findById(
        interaction.id,
        admin.id,
        true,
      );
      expect(found).not.toBeNull();
      expect(found?.id).toBe(interaction.id);
    });

    test("findById returns interaction for user with profile access", async ({
      makeUser,
      makeAdmin,
      makeOrganization,
      makeMember,
      makeTeam,
      makeAgent,
    }) => {
      const user = await makeUser();
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });
      await makeMember(user.id, org.id);

      // Create team and add user
      const team = await makeTeam(org.id, admin.id);
      await TeamModel.addMember(team.id, user.id);

      const agent = await makeAgent({
        organizationId: org.id,
        name: "Test Agent",
        access: { teams: [team.id] },
      });

      const interaction = await InteractionModel.create({
        profileId: agent.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const found = await InteractionModel.findById(
        interaction.id,
        user.id,
        false,
      );
      expect(found).not.toBeNull();
      expect(found?.id).toBe(interaction.id);
    });

    test("findById returns interaction for org-wide agent", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeAgent,
    }) => {
      const user = await makeUser();
      const organization = await makeOrganization();
      await makeMember(user.id, organization.id);

      // Teamless agent is org-wide
      const agent = await makeAgent({
        organizationId: organization.id,
        name: "Test Agent",
      });

      const interaction = await InteractionModel.create({
        profileId: agent.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const found = await InteractionModel.findById(
        interaction.id,
        user.id,
        false,
      );
      // Org-wide agents are accessible to all members
      expect(found).not.toBeNull();
      expect(found?.id).toBe(interaction.id);
    });
  });

  describe("findAllPaginated filters", () => {
    test("filters by profileId", async ({ makeAdmin, makeAgent }) => {
      const admin = await makeAdmin();

      const agent1 = await makeAgent({
        name: "Agent 1",
      });
      const agent2 = await makeAgent({
        name: "Agent 2",
      });

      await InteractionModel.create({
        profileId: agent1.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await InteractionModel.create({
        profileId: agent2.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const interactions = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { profileId: agent1.id },
      );

      expect(interactions.data).toHaveLength(1);
      expect(interactions.data[0].profileId).toBe(agent1.id);
    });

    test("filters by externalAgentId", async ({ makeAdmin, makeAgent }) => {
      const admin = await makeAdmin();

      const agent = await makeAgent({
        name: "Agent",
      });

      await InteractionModel.create({
        profileId: agent.id,
        externalAgentId: "my-app-prod",
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await InteractionModel.create({
        profileId: agent.id,
        externalAgentId: "my-app-staging",
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await InteractionModel.create({
        profileId: agent.id,
        // No externalAgentId
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r3",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const interactions = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { externalAgentId: "my-app-prod" },
      );

      expect(interactions.data).toHaveLength(1);
      expect(interactions.data[0].externalAgentId).toBe("my-app-prod");
    });

    test("filters by both profileId and externalAgentId", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();

      const agent1 = await makeAgent({
        name: "Agent 1",
      });
      const agent2 = await makeAgent({
        name: "Agent 2",
      });

      // Agent 1 with external ID
      await InteractionModel.create({
        profileId: agent1.id,
        externalAgentId: "my-app",
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Agent 1 without external ID
      await InteractionModel.create({
        profileId: agent1.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Agent 2 with same external ID
      await InteractionModel.create({
        profileId: agent2.id,
        externalAgentId: "my-app",
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r3",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const interactions = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { profileId: agent1.id, externalAgentId: "my-app" },
      );

      expect(interactions.data).toHaveLength(1);
      expect(interactions.data[0].profileId).toBe(agent1.id);
      expect(interactions.data[0].externalAgentId).toBe("my-app");
    });

    test("filters respect access control for non-admin users", async ({
      makeUser,
      makeAdmin,
      makeOrganization,
      makeMember,
      makeTeam,
      makeAgent,
    }) => {
      const user = await makeUser();
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });
      await makeMember(user.id, org.id);

      const team = await makeTeam(org.id, admin.id);
      await TeamModel.addMember(team.id, user.id);

      const accessibleAgent = await makeAgent({
        organizationId: org.id,
        name: "Accessible Agent",
        access: { teams: [team.id] },
      });
      // Org-wide agent (no teams) is also accessible
      const orgWideAgent = await makeAgent({
        organizationId: org.id,
        name: "Org-Wide Agent",
      });

      // Interaction for team-scoped agent
      await InteractionModel.create({
        profileId: accessibleAgent.id,
        externalAgentId: "my-app",
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Interaction for org-wide agent with same external ID
      await InteractionModel.create({
        profileId: orgWideAgent.id,
        externalAgentId: "my-app",
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // User sees both: team-scoped + org-wide agent interactions
      const interactions = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        user.id,
        false,
        { externalAgentId: "my-app" },
      );

      expect(interactions.data).toHaveLength(2);
    });

    test("filters by userId", async ({ makeAdmin, makeUser, makeAgent }) => {
      const admin = await makeAdmin();
      const user1 = await makeUser();
      const user2 = await makeUser();

      const agent = await makeAgent({
        name: "Agent",
      });

      // Interaction with user1
      await InteractionModel.create({
        profileId: agent.id,
        userId: user1.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Interaction with user2
      await InteractionModel.create({
        profileId: agent.id,
        userId: user2.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Interaction without userId
      await InteractionModel.create({
        profileId: agent.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r3",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const interactions = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { userId: user1.id },
      );

      expect(interactions.data).toHaveLength(1);
      expect(interactions.data[0].userId).toBe(user1.id);
    });
  });

  describe("date range filtering", () => {
    test("filters by startDate", async ({ makeAdmin, makeAgent }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // Create interactions with different timestamps
      const now = new Date();
      const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);

      // Interaction from 2 days ago
      await InteractionModel.create({
        profileId: agent.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: twoDaysAgo.getTime(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Interaction from yesterday
      await InteractionModel.create({
        profileId: agent.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r2",
          object: "chat.completion",
          created: yesterday.getTime(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Filter for interactions from yesterday onwards
      const interactions = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { startDate: yesterday },
      );

      // Should include yesterday's interaction and possibly the one just created
      expect(interactions.data.length).toBeGreaterThanOrEqual(1);
    });

    test("filters by endDate", async ({ makeAdmin, makeAgent }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // Create interactions
      await InteractionModel.create({
        profileId: agent.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Filter for interactions before a past date (should exclude all current interactions)
      const pastDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const interactions = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { endDate: pastDate },
      );

      // Should not include the just-created interaction
      expect(
        interactions.data.every(
          (i) => new Date(i.createdAt).getTime() <= pastDate.getTime(),
        ),
      ).toBe(true);
    });

    test("filters by date range (startDate and endDate)", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // Create an interaction
      await InteractionModel.create({
        profileId: agent.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Filter for interactions in a date range that includes now
      const startDate = new Date(Date.now() - 24 * 60 * 60 * 1000); // yesterday
      const endDate = new Date(Date.now() + 24 * 60 * 60 * 1000); // tomorrow

      const interactions = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { startDate, endDate },
      );

      expect(interactions.data.length).toBeGreaterThanOrEqual(1);
      expect(
        interactions.data.every((i) => {
          const createdAt = new Date(i.createdAt).getTime();
          return (
            createdAt >= startDate.getTime() && createdAt <= endDate.getTime()
          );
        }),
      ).toBe(true);
    });

    test("date filter works with other filters", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent1 = await makeAgent({
        name: "Agent 1",
      });
      const agent2 = await makeAgent({
        name: "Agent 2",
      });

      // Create interactions for both agents
      await InteractionModel.create({
        profileId: agent1.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await InteractionModel.create({
        profileId: agent2.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Filter by profileId and date range
      const startDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const endDate = new Date(Date.now() + 24 * 60 * 60 * 1000);

      const interactions = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { profileId: agent1.id, startDate, endDate },
      );

      expect(interactions.data).toHaveLength(1);
      expect(interactions.data[0].profileId).toBe(agent1.id);
    });
  });

  describe("getSessions date filtering", () => {
    test("filters sessions by date range", async ({ makeAdmin, makeAgent }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // Create interaction
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "test-session",
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Filter for sessions in a date range that includes now
      const startDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const endDate = new Date(Date.now() + 24 * 60 * 60 * 1000);

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { startDate, endDate },
      );

      expect(sessions.data.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe("getSessions last-user-message preview (T-1015)", () => {
    test("returns a truncated preview and never the raw request", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      const longMessage = "m".repeat(500);
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "preview-session",
        request: {
          model: "gpt-4",
          messages: [
            { role: "user", content: "earlier turn" },
            { role: "assistant", content: "ack" },
            { role: "user", content: longMessage },
          ],
        },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "preview-session" },
      );

      expect(sessions.data).toHaveLength(1);
      const session = sessions.data[0];
      expect(session.lastUserMessagePreview).toBe(longMessage.slice(0, 200));
      expect(session).not.toHaveProperty("lastInteractionRequest");
    });

    test("previews a guardrail's call only when the session has nothing else", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({ name: "Agent" });
      const baseTime = Date.now();
      // A consult quotes the call it judges, here a title-generation request.
      const judged =
        '{"tool":"Task","prompt":"Please write a 5-10 word title"}';
      const turn = (params: {
        sessionId: string;
        content: string;
        source: "api" | "guardrail:annotator";
        seconds: number;
      }) =>
        InteractionModel.create({
          profileId: agent.id,
          sessionId: params.sessionId,
          source: params.source,
          createdAt: new Date(baseTime + params.seconds * 1000),
          request: {
            model: "gpt-4",
            messages: [{ role: "user", content: params.content }],
          },
          response: {
            id: "r1",
            object: "chat.completion",
            created: Date.now(),
            model: "gpt-4",
            choices: [],
          },
          type: "openai:chatCompletions",
        });
      // Four turns, then more guardrail calls than even the deep re-read holds.
      for (const n of [1, 2, 3, 4])
        await turn({
          sessionId: "mixed",
          content: `turn ${n}`,
          source: "api",
          seconds: n,
        });
      for (let n = 5; n < 30; n++)
        await turn({
          sessionId: "mixed",
          content: `annotate call ${n}`,
          source: "guardrail:annotator",
          seconds: n,
        });
      await turn({
        sessionId: "guardrail-only",
        content: judged,
        source: "guardrail:annotator",
        seconds: 8,
      });

      const preview = async (sessionId: string) => {
        const sessions = await InteractionModel.getSessions(
          { limit: 100, offset: 0 },
          admin.id,
          true,
          { sessionId },
        );
        return sessions.data.map((s) => s.lastUserMessagePreview);
      };

      expect(await preview("mixed")).toEqual(["turn 4"]);
      expect(await preview("guardrail-only")).toEqual([judged]);
      const detail = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { sessionId: "mixed" },
      );
      expect(
        new Set(
          detail.data.map(
            (i) =>
              `${i.source} ${(i as unknown as { requestType: string }).requestType}`,
          ),
        ),
      ).toEqual(new Set(["guardrail:annotator subagent", "api main"]));
      const summaries = await InteractionModel.findSummariesPaginated({
        pagination: { limit: 100, offset: 0 },
        filters: { sessionId: "mixed" },
      });
      expect(
        new Set(summaries.data.map((i) => `${i.source} ${i.requestType}`)),
      ).toEqual(new Set(["guardrail:annotator subagent", "api main"]));
    });
  });

  describe("getSessions delta-encoded previews across many sessions", () => {
    // The chosen tip of every session on a page is reconstructed in one batch.
    // Each session must still get its own reconstructed request back: a batch
    // that mixed rows up would show one session's message under another.
    test("reconstructs each session's own last message", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Delta Agent",
      });

      const sessionCount = 5;
      const tipIds: string[] = [];
      for (let i = 0; i < sessionCount; i++) {
        // Two turns per session, both delta-eligible: the second stores only
        // the delta, so its preview is only correct after reconstruction.
        for (const turn of [1, 2]) {
          const created = await InteractionModel.create({
            profileId: agent.id,
            sessionId: `delta-session-${i}`,
            sessionSource: CLAUDE_METADATA_SESSION_SOURCE,
            type: "anthropic:messages",
            request: {
              model: "claude-3-5-sonnet",
              messages: [
                { role: "user", content: `session ${i} turn 1` },
                ...(turn === 2
                  ? [
                      { role: "assistant", content: "ack" },
                      { role: "user", content: `session ${i} turn 2` },
                    ]
                  : []),
              ],
            },
            response: {
              id: `r-${i}-${turn}`,
              object: "chat.completion",
              created: Date.now(),
              model: "claude-3-5-sonnet",
              choices: [],
            },
          });
          if (turn === 2) tipIds.push(created.id);
        }
      }

      // Guard the premise: each session's tip must actually be delta-stored,
      // otherwise the previews below would be correct without reconstruction
      // and this test would pass while the batch path stayed unexercised.
      const storedTips = await db
        .select({
          id: schema.interactionsTable.id,
          threadId: schema.interactionsTable.threadId,
        })
        .from(schema.interactionsTable)
        .where(inArray(schema.interactionsTable.id, tipIds));
      expect(storedTips).toHaveLength(sessionCount);
      for (const tip of storedTips) {
        expect(tip.threadId).not.toBeNull();
      }

      // Scoped to this test's agent: an agent admin's session list is not
      // otherwise narrowed, so an unfiltered call would also see rows written
      // by whichever tests ran before this one.
      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { profileId: agent.id },
      );

      expect(sessions.data).toHaveLength(sessionCount);
      for (const session of sessions.data) {
        const index = session.sessionId?.replace("delta-session-", "");
        expect(session.lastUserMessagePreview).toBe(`session ${index} turn 2`);
      }
    });
  });

  describe("getSessions total", () => {
    test("paginates mixed session and sessionless summaries before returning aggregates", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Pagination Agent",
      });
      const baseTime = new Date("2020-01-01T00:00:00.000Z").getTime();
      const rows = [
        { sessionId: "page-older", seconds: 0, inputTokens: 1 },
        { sessionId: "page-older", seconds: 1, inputTokens: 2 },
        { sessionId: "page-newer", seconds: 2, inputTokens: 10 },
        { sessionId: "page-newer", seconds: 3, inputTokens: 20 },
        { sessionId: null, seconds: 4, inputTokens: 100 },
      ];

      for (const row of rows) {
        await InteractionModel.create({
          profileId: agent.id,
          sessionId: row.sessionId,
          createdAt: new Date(baseTime + row.seconds * 1000),
          request: { model: "gpt-4", messages: [] },
          response: {
            id: `response-${row.seconds}`,
            object: "chat.completion",
            created: row.seconds,
            model: "gpt-4",
            choices: [],
          },
          type: "openai:chatCompletions",
          inputTokens: row.inputTokens,
        });
      }

      const firstPage = await InteractionModel.getSessions(
        { limit: 2, offset: 0 },
        admin.id,
        true,
        { profileId: agent.id },
      );

      expect(firstPage.pagination.total).toBe(3);
      expect(firstPage.data.map((session) => session.sessionId)).toEqual([
        null,
        "page-newer",
      ]);
      expect(firstPage.data[0].interactionId).not.toBeNull();
      expect(firstPage.data[0].requestCount).toBe(1);
      expect(firstPage.data[1].requestCount).toBe(2);
      expect(firstPage.data[1].totalInputTokens).toBe(30);

      const secondPage = await InteractionModel.getSessions(
        { limit: 2, offset: 2 },
        admin.id,
        true,
        { profileId: agent.id },
      );

      expect(secondPage.pagination.total).toBe(3);
      expect(secondPage.data).toHaveLength(1);
      expect(secondPage.data[0].sessionId).toBe("page-older");
      expect(secondPage.data[0].requestCount).toBe(2);
      expect(secondPage.data[0].totalInputTokens).toBe(3);
    });

    // The total is reused across the pages of one sweep, so it must be keyed by
    // the filter set — otherwise a filtered page reports the unfiltered count.
    test("reports a total per filter set, not the first one computed", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Total Agent",
      });

      for (const sessionId of ["total-a", "total-b", "total-c"]) {
        await InteractionModel.create({
          profileId: agent.id,
          sessionId,
          request: {
            model: "gpt-4",
            messages: [{ role: "user", content: "x" }],
          },
          response: {
            id: sessionId,
            object: "chat.completion",
            created: Date.now(),
            model: "gpt-4",
            choices: [],
          },
          type: "openai:chatCompletions",
        });
      }

      // Scoped to this test's agent so the totals are this test's rows only.
      const all = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { profileId: agent.id },
      );
      expect(all.pagination.total).toBe(3);

      const filtered = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { profileId: agent.id, sessionId: "total-a" },
      );
      expect(filtered.pagination.total).toBe(1);

      // Back to the broader sweep, on a later page: still its own total, not
      // the narrower one just computed.
      const allAgain = await InteractionModel.getSessions(
        { limit: 100, offset: 1 },
        admin.id,
        true,
        { profileId: agent.id },
      );
      expect(allAgain.pagination.total).toBe(3);
    });
  });

  // The session page is normally found by walking interactions newest-first and
  // taking distinct session keys; when a filter matches too few sessions across
  // too many rows, that walk gives up and groups the whole table instead. Both
  // paths must return the same page, so pin them against each other rather than
  // trusting the rarely-taken one.
  describe("getSessions key-walk and whole-table fallback agree", () => {
    test("both strategies return the same page in the same order", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({
        name: "Scan Fallback Agent",
      });
      const baseTime = new Date("2021-06-01T00:00:00.000Z").getTime();
      // Two multi-row sessions plus a sessionless row, so the page mixes both
      // key kinds and ordering is decided by each session's newest row.
      const rows = [
        { sessionId: "scan-oldest", seconds: 0 },
        { sessionId: "scan-oldest", seconds: 1 },
        { sessionId: "scan-middle", seconds: 2 },
        { sessionId: "scan-middle", seconds: 3 },
        { sessionId: null, seconds: 4 },
      ];
      for (const row of rows) {
        await InteractionModel.create({
          profileId: agent.id,
          sessionId: row.sessionId,
          createdAt: new Date(baseTime + row.seconds * 1000),
          request: { model: "gpt-4", messages: [] },
          response: {
            id: `scan-response-${row.seconds}`,
            object: "chat.completion",
            created: row.seconds,
            model: "gpt-4",
            choices: [],
          },
          type: "openai:chatCompletions",
          inputTokens: 1,
        });
      }

      const where = eq(schema.interactionsTable.profileId, agent.id);
      // Reaching the private helper directly is the only way to pin the two
      // strategies against each other: which one runs is an internal decision,
      // and forcing the fallback through the public API would mean seeding
      // more rows than the production budget allows.
      const findKeys = (
        InteractionModel as unknown as {
          findSessionKeysForPage: (
            whereClause: SQL | undefined,
            pagination: { limit: number; offset: number },
            maxScanRows?: number,
          ) => Promise<
            Array<{ sessionId: string | null; interactionId: string | null }>
          >;
        }
      ).findSessionKeysForPage.bind(InteractionModel);

      for (const pagination of [
        { limit: 2, offset: 0 },
        { limit: 2, offset: 1 },
        { limit: 5, offset: 0 },
      ]) {
        const walked = await findKeys(where, pagination);
        // maxScanRows 0 skips the walk entirely and takes the fallback.
        const grouped = await findKeys(where, pagination, 0);
        expect(walked).toEqual(grouped);
      }

      // And the shared answer is the expected newest-first ordering.
      const firstPage = await findKeys(where, { limit: 3, offset: 0 });
      expect(firstPage.map((k) => k.sessionId)).toEqual([
        null,
        "scan-middle",
        "scan-oldest",
      ]);
      expect(firstPage[0].interactionId).not.toBeNull();
    });
  });

  describe("getSessions billing-mode split", () => {
    test("splits session cost into billed and subscription", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });
      const base = {
        profileId: agent.id,
        sessionId: "billing-split-session",
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r",
          object: "chat.completion" as const,
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions" as const,
      };
      // Same session, mixed billing modes: $1 + $1 metered, $5 subscription.
      await InteractionModel.create({
        ...base,
        cost: "1.0000000000",
        billingMode: "metered",
      });
      await InteractionModel.create({
        ...base,
        cost: "1.0000000000",
        billingMode: "metered",
      });
      await InteractionModel.create({
        ...base,
        cost: "5.0000000000",
        billingMode: "subscription",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
      );
      const session = sessions.data.find(
        (s) => s.sessionId === "billing-split-session",
      );
      expect(session).toBeDefined();
      // Full list price is unchanged; billed spend is metered-only; the
      // subscription portion is tracked separately.
      expect(Number(session?.totalCost)).toBeCloseTo(7, 5);
      expect(Number(session?.totalBilledCost)).toBeCloseTo(2, 5);
      expect(Number(session?.totalSubscriptionCost)).toBeCloseTo(5, 5);
    });
  });

  describe("getSessions model pool attempts", () => {
    test("counts the attempts a pool failed over", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({ name: "Agent" });
      const base = {
        profileId: agent.id,
        sessionId: "failed-over-session",
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r",
          object: "chat.completion" as const,
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions" as const,
      };
      await InteractionModel.create({
        ...base,
        attempt: 1,
        attemptOutcome: "failed_over",
        failureReason: "429",
      });
      await InteractionModel.create({
        ...base,
        attempt: 2,
        attemptOutcome: "answered",
      });
      await InteractionModel.create(base);

      const sessions = await InteractionModel.getSessionsCursor(
        { limit: 100 },
        admin.id,
        true,
      );
      const session = sessions.data.find(
        (s) => s.sessionId === "failed-over-session",
      );
      expect(session?.requestCount).toBe(3);
      expect(session?.failedOverCount).toBe(1);
    });
  });

  describe("getSessions failure status", () => {
    test("counts failed requests, apart from failed-over attempts, and the chat's errors", async ({
      makeAdmin,
      makeAgent,
      makeOrganization,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      const agent = await makeAgent({ name: "Agent", organizationId: org.id });
      const conversation = await ConversationModel.create({
        userId: admin.id,
        organizationId: org.id,
        agentId: agent.id,
      });
      await ConversationChatErrorModel.create({
        conversationId: conversation.id,
        error: {
          code: ChatErrorCode.Unknown,
          message: "Guardrails could not settle a withheld tool call",
          isRetryable: false,
        },
      });
      const answered = {
        id: "r",
        object: "chat.completion" as const,
        created: Date.now(),
        model: "gpt-4",
        choices: [],
      };
      const base = {
        profileId: agent.id,
        sessionId: conversation.id,
        request: { model: "gpt-4", messages: [] },
        type: "openai:chatCompletions" as const,
      };
      const ok = await InteractionModel.create({ ...base, response: answered });
      // Rejected before any usage arrived.
      const rejected = await InteractionModel.create({
        ...base,
        response: { error: "400 Bad Request" },
      });
      // Failed after usage came back: the reply is kept, the error beside it.
      const cutOff = await InteractionModel.create({
        ...base,
        response: { ...answered, error: "stream ended early" },
      });
      // A pool retried this one, so the request itself did not fail.
      await InteractionModel.create({
        ...base,
        response: { error: "429" },
        attempt: 1,
        attemptOutcome: "failed_over",
      });

      expect([ok, rejected, cutOff].map((row) => row.failed)).toEqual([
        false,
        true,
        true,
      ]);
      const sessions = await InteractionModel.getSessionsCursor(
        { limit: 100 },
        admin.id,
        true,
      );
      const session = sessions.data.find(
        (s) => s.sessionId === conversation.id,
      );
      expect(session).toMatchObject({
        requestCount: 4,
        failedOverCount: 1,
        failedRequestCount: 2,
        chatErrorCount: 1,
      });
    });

    test("a session that is no chat conversation has no chat errors", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({ name: "Agent" });
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "claude-code-session",
        request: { model: "gpt-4", messages: [] },
        response: { error: "529 Overloaded" },
        type: "openai:chatCompletions",
      });

      const sessions = await InteractionModel.getSessionsCursor(
        { limit: 100 },
        admin.id,
        true,
      );
      expect(
        sessions.data.find((s) => s.sessionId === "claude-code-session"),
      ).toMatchObject({ failedRequestCount: 1, chatErrorCount: 0 });
    });
  });

  describe("getSessions Archestra Chat session identity (T-894)", () => {
    // A new Archestra Chat fires two LLM calls that share one session_id (the
    // conversation id): the user's turn under their agent (source "chat") and
    // the auto title-generation call under the built-in title subagent
    // (source "chat:title_generation"). The sessions listing must treat this as
    // ONE session, not two, and attribute it to the user's agent.
    async function seedChatPlusTitleGen(sessionId: string) {
      const chatAgent = await AgentModel.create(
        { name: "My Assistant", teams: [] },
        undefined,
        accessGrants("org"),
      );
      const titleAgent = await AgentModel.create(
        {
          name: "Chat Title Generation Subagent",
          teams: [],
          builtInAgentConfig: {
            name: BUILT_IN_AGENT_IDS.CHAT_TITLE_GENERATION,
          },
        },
        undefined,
        accessGrants("org"),
      );
      const base = {
        sessionId,
        sessionSource: "header",
        request: {
          model: "gpt-4",
          messages: [{ role: "user", content: "Reply with just hello" }],
        },
        response: {
          id: "r",
          object: "chat.completion" as const,
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions" as const,
      };
      await InteractionModel.create({
        ...base,
        profileId: chatAgent.id,
        source: "chat",
      });
      await InteractionModel.create({
        ...base,
        profileId: titleAgent.id,
        source: "chat:title_generation",
      });
      return { chatAgent, titleAgent };
    }

    test("collapses the chat and its title-generation subagent into a single session attributed to the primary agent", async ({
      makeAdmin,
    }) => {
      const admin = await makeAdmin();
      const sessionId = "t894-session-collapse";
      const { chatAgent } = await seedChatPlusTitleGen(sessionId);

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId },
      );

      // One chat => one session (previously it split into two because the
      // GROUP BY keyed on profile_id/agent name).
      expect(sessions.data).toHaveLength(1);
      expect(sessions.pagination.total).toBe(1);
      // Both interactions are counted within that one session.
      expect(sessions.data[0].requestCount).toBe(2);
      // Attributed to the user's (non-built-in) agent — id AND name from the
      // same agent, never the built-in title subagent.
      expect(sessions.data[0].profileId).toBe(chatAgent.id);
      expect(sessions.data[0].profileName).toBe("My Assistant");
      // The type comes from the same agent, so the header can tell a proxy or
      // gateway session from an agent's.
      expect(sessions.data[0].profileAgentType).toBe(chatAgent.agentType);
    });

    test("badges the auxiliary chat call as a subagent and the user turn as main in the session detail list", async ({
      makeAdmin,
    }) => {
      const admin = await makeAdmin();
      const sessionId = "t894-session-badges";
      await seedChatPlusTitleGen(sessionId);

      const result = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { sessionId },
      );

      const bySource = new Map(
        result.data.map((i) => [
          i.source,
          i as unknown as { source: string | null; requestType: string },
        ]),
      );
      expect(bySource.get("chat")?.requestType).toBe("main");
      expect(bySource.get("chat:title_generation")?.requestType).toBe(
        "subagent",
      );
    });

    test("classifies OpenCode title and tool-spawning requests across native provider formats", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });
      const sessionId = "opencode-request-types";
      const geminiResponse = {
        candidates: [
          {
            content: { role: "model", parts: [{ text: "Response" }] },
            finishReason: "STOP",
            index: 0,
          },
        ],
        modelVersion: "gemini-model",
      } as unknown as InsertInteraction["response"];
      const responsesResponse = {
        id: "response-id",
        object: "response",
        created: Date.now(),
        model: "responses-model",
      } as unknown as InsertInteraction["response"];

      const geminiTitle = await InteractionModel.create({
        profileId: agent.id,
        sessionId,
        sessionSource: "opencode_session",
        source: "opencode:title",
        type: "gemini:generateContent",
        request: {
          contents: [{ role: "user", parts: [{ text: "Title this" }] }],
          systemInstruction: {
            parts: [{ text: "You are a title generator." }],
          },
        },
        response: geminiResponse,
      });
      const geminiMain = await InteractionModel.create({
        profileId: agent.id,
        sessionId,
        sessionSource: "opencode_session",
        source: "opencode:main",
        type: "gemini:generateContent",
        request: {
          contents: [{ role: "user", parts: [{ text: "Do the work" }] }],
          systemInstruction: {
            parts: [{ text: "You are a coding agent." }],
          },
          tools: [{ functionDeclarations: [{ name: "task" }] }],
        } as unknown as InsertInteraction["request"],
        response: geminiResponse,
      });
      const responsesTitle = await InteractionModel.create({
        profileId: agent.id,
        sessionId,
        sessionSource: "opencode_session",
        source: "opencode:compaction",
        type: "openai:responses",
        request: {
          model: "responses-model",
          instructions: "You are a title generator.",
          input: [{ role: "user", content: "Title this" }],
        } as unknown as InsertInteraction["request"],
        response: responsesResponse,
      });
      const responsesMain = await InteractionModel.create({
        profileId: agent.id,
        sessionId,
        sessionSource: "opencode_session",
        source: "opencode:subagent",
        type: "openai:responses",
        request: {
          model: "responses-model",
          instructions: "You are a coding agent.",
          input: [{ role: "user", content: "Do the work" }],
          tools: [{ type: "function", name: "task" }],
        } as unknown as InsertInteraction["request"],
        response: responsesResponse,
      });

      const result = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { sessionId },
      );
      const bySource = new Map(
        result.data.map((interaction) => [
          interaction.source,
          (interaction as unknown as { requestType: string }).requestType,
        ]),
      );
      expect(bySource).toEqual(
        new Map([
          ["opencode:title", "subagent"],
          ["opencode:main", "main"],
          ["opencode:compaction", "subagent"],
          ["opencode:subagent", "subagent"],
        ]),
      );

      // Kilo Code frames its turns as OpenCode does, under its own sources.
      const kiloSessionId = `${sessionId}-kilo`;
      for (const source of ["kilo:main", "kilo:title"] as const) {
        await InteractionModel.create({
          profileId: agent.id,
          sessionId: kiloSessionId,
          sessionSource: "kilo_session",
          source,
          type: "openai:responses",
          request: {
            model: "responses-model",
            instructions: "You are a coding agent.",
            input: [{ role: "user", content: "Do the work" }],
            tools: [{ type: "function", name: "task" }],
          } as unknown as InsertInteraction["request"],
          response: responsesResponse,
        });
      }
      const kiloResult = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { sessionId: kiloSessionId },
      );
      expect(
        new Map(
          kiloResult.data.map((interaction) => [
            interaction.source,
            (interaction as unknown as { requestType: string }).requestType,
          ]),
        ),
      ).toEqual(
        new Map([
          ["kilo:main", "main"],
          ["kilo:title", "subagent"],
        ]),
      );

      const summaries = await InteractionModel.findSummariesPaginated({
        pagination: { limit: 100, offset: 0 },
        filters: { sessionId },
      });
      const summaryTypes = new Map(
        summaries.data.map((interaction) => [
          interaction.id,
          interaction.requestType,
        ]),
      );
      expect(summaryTypes).toEqual(
        new Map([
          [geminiTitle.id, "subagent"],
          [geminiMain.id, "main"],
          [responsesTitle.id, "subagent"],
          [responsesMain.id, "subagent"],
        ]),
      );

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId },
      );
      expect(sessions.data[0]?.lastInteractionId).toBe(geminiMain.id);
    });

    test("badges OpenCode title generation as a subagent and the tool-using turn as main", async ({
      makeAdmin,
    }) => {
      const admin = await makeAdmin();
      const agent = await AgentModel.create({
        name: "Agent",
        teams: [],
        scope: "org",
      });
      const sessionId = "opencode-title-vs-main";
      const openaiResponse = {
        id: "r",
        object: "chat.completion" as const,
        created: Date.now(),
        model: "k3",
        choices: [],
      };
      await InteractionModel.create({
        profileId: agent.id,
        sessionId,
        sessionSource: "opencode_session",
        type: "vllm:chatCompletions",
        request: {
          model: "k3",
          messages: [
            { role: "system", content: "You are a title generator." },
            { role: "user", content: "43" },
          ],
        },
        response: openaiResponse,
      });
      await InteractionModel.create({
        profileId: agent.id,
        sessionId,
        sessionSource: "opencode_session",
        type: "vllm:chatCompletions",
        request: {
          model: "k3",
          tools: [
            {
              type: "function",
              function: { name: "task", description: "spawn" },
            },
            {
              type: "function",
              function: { name: "bash", description: "shell" },
            },
          ],
          messages: [
            { role: "system", content: "You are opencode, a coding agent." },
            { role: "user", content: "43" },
          ],
        },
        response: openaiResponse,
      });

      const result = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { sessionId },
      );
      const types = result.data.map(
        (row) => (row as unknown as { requestType?: string }).requestType,
      );
      expect(types.sort()).toEqual(["main", "subagent"]);
    });
  });

  describe("getSessions auth attribution", () => {
    test("aggregates auth methods and authenticated app names", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "auth-attribution-session",
        authMethod: "oauth_client_credentials",
        authenticatedAppId: "app-1",
        authenticatedAppName: "Backend Service",
        request: {
          model: "gpt-4",
          messages: [{ role: "user", content: "First request" }],
        },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "auth-attribution-session",
        authMethod: "oauth_user",
        authenticatedAppId: "app-2",
        authenticatedAppName: "User OAuth App, Inc.",
        request: {
          model: "gpt-4",
          messages: [{ role: "user", content: "Second request" }],
        },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "auth-attribution-session" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].authMethods).toEqual(
        expect.arrayContaining(["oauth_client_credentials", "oauth_user"]),
      );
      expect(sessions.data[0].authenticatedAppNames).toEqual(
        expect.arrayContaining(["Backend Service", "User OAuth App, Inc."]),
      );
    });
  });

  describe("getSessions user attribution", () => {
    test("keeps a user name containing a comma as a single entry", async ({
      makeAdmin,
      makeUser,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      // "Last, First" display names (common for enterprise IdP / MS Teams
      // accounts) must not be split into multiple names by the aggregation
      const commaNameUser = await makeUser({ name: "Doe, Jane Q." });
      const plainNameUser = await makeUser({ name: "John Smith" });
      const agent = await makeAgent({
        name: "Agent",
      });

      for (const [index, user] of [commaNameUser, plainNameUser].entries()) {
        await InteractionModel.create({
          profileId: agent.id,
          sessionId: "comma-user-name-session",
          userId: user.id,
          request: {
            model: "gpt-4",
            messages: [{ role: "user", content: `Request ${index}` }],
          },
          response: {
            id: `r${index}`,
            object: "chat.completion",
            created: Date.now(),
            model: "gpt-4",
            choices: [],
          },
          type: "openai:chatCompletions",
        });
      }

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "comma-user-name-session" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].userNames).toEqual([
        "Doe, Jane Q.",
        "John Smith",
      ]);
    });
  });

  describe("getSessions source filtering", () => {
    test("filters sessions by source", async ({ makeAdmin, makeAgent }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // Create interactions with different sources
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "api-session",
        source: "api",
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "chat-session",
        source: "chat",
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await InteractionModel.create({
        profileId: null,
        source: "knowledge:embedding",
        request: {
          model: "text-embedding-3-small",
          input: ["test"],
          dimensions: 1536,
        },
        response: {
          object: "list",
          data: [{ object: "embedding", embedding: [], index: 0 }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 10, total_tokens: 10 },
        },
        type: "openai:embeddings",
        model: "text-embedding-3-small",
        inputTokens: 10,
        outputTokens: 0,
      });

      await InteractionModel.create({
        profileId: null,
        source: "knowledge:reranker",
        request: {
          model: "gpt-4o",
          messages: [{ role: "user", content: "Rerank these passages" }],
        },
        response: {
          id: "r3",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4o",
          choices: [],
        },
        type: "openai:chatCompletions",
        model: "gpt-4o",
        inputTokens: 50,
        outputTokens: 20,
      });

      // Filter by "api" source
      const apiSessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { source: "api" },
      );
      expect(apiSessions.data).toHaveLength(1);
      expect(apiSessions.data[0].source).toBe("api");

      // Filter by "knowledge:embedding" source
      const embeddingSessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { source: "knowledge:embedding" },
      );
      expect(embeddingSessions.data).toHaveLength(1);
      expect(embeddingSessions.data[0].source).toBe("knowledge:embedding");

      // Filter by "knowledge:reranker" source
      const rerankerSessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { source: "knowledge:reranker" },
      );
      expect(rerankerSessions.data).toHaveLength(1);
      expect(rerankerSessions.data[0].source).toBe("knowledge:reranker");

      // No filter returns all
      const allSessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
      );
      expect(allSessions.data).toHaveLength(4);
    });

    test("filters sessions by client (external_agent_id)", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      const make = (sessionId: string, externalAgentId: string | null) =>
        InteractionModel.create({
          profileId: agent.id,
          sessionId,
          source: "api",
          externalAgentId,
          request: { model: "gpt-4", messages: [] },
          response: {
            id: sessionId,
            object: "chat.completion",
            created: Date.now(),
            model: "gpt-4",
            choices: [],
          },
          type: "openai:chatCompletions",
        });

      // Distinct Claude apps and legacy attribution must filter independently.
      await make("auto-claude-session", CLAUDE_CLIENT_ID);
      await make("claude-code-session", CLAUDE_CODE_CLIENT_ID);
      await make("desktop-session", CLAUDE_DESKTOP_CLIENT_ID);
      await make("codex-session", CODEX_CLIENT_ID);
      await make("customer-session", "my-custom-agent");
      await make("plain-session", null);

      // The legacy Claude filter includes generic and explicit Code attribution.
      const claude = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { client: CLAUDE_CLIENT_FILTER },
      );
      expect(claude.data).toHaveLength(2);
      expect(claude.data.flatMap((s) => s.externalAgentIds).sort()).toEqual([
        CLAUDE_CLIENT_ID,
        CLAUDE_CODE_CLIENT_ID,
      ]);

      for (const [client, ids] of [
        ["claude-code", [CLAUDE_CLIENT_ID, CLAUDE_CODE_CLIENT_ID]],
        ["claude-desktop", [CLAUDE_DESKTOP_CLIENT_ID]],
      ] as const) {
        const result = await InteractionModel.getSessions(
          { limit: 100, offset: 0 },
          admin.id,
          true,
          { client },
        );
        expect(result.data).toHaveLength(ids.length);
        expect(
          result.data.flatMap((session) => session.externalAgentIds).sort(),
        ).toEqual([...ids].sort());
      }

      // Filter to Codex — only the Codex client id.
      const codex = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { client: CODEX_CLIENT_FILTER },
      );
      expect(codex.data).toHaveLength(1);
      expect(codex.data.flatMap((s) => s.externalAgentIds)).toEqual([
        CODEX_CLIENT_ID,
      ]);

      // No filter returns all six
      const all = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
      );
      expect(all.data).toHaveLength(6);
    });

    test("marks mixed-source chat sessions without promoting compaction to the session source", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "mixed-chat-session",
        source: "chat",
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "mixed-chat-session",
        source: "chat:compaction",
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].source).toBeNull();
      expect(sessions.data[0].sources).toEqual(
        expect.arrayContaining(["chat", "chat:compaction"]),
      );
    });

    test("returns empty when filtering by source with no matches", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "api-session",
        source: "api",
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { source: "knowledge:embedding" },
      );
      expect(sessions.data).toHaveLength(0);
    });

    test("can create embedding interaction with null profileId", async () => {
      const interaction = await InteractionModel.create({
        profileId: null,
        source: "knowledge:embedding",
        type: "openai:embeddings",
        request: {
          model: "text-embedding-3-small",
          input: ["hello world"],
          dimensions: 1536,
        },
        response: {
          object: "list",
          data: [{ object: "embedding", embedding: [], index: 0 }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 5, total_tokens: 5 },
        },
        model: "text-embedding-3-small",
        inputTokens: 5,
        outputTokens: 0,
      });

      expect(interaction).toBeDefined();
      expect(interaction.id).toBeDefined();
      expect(interaction.profileId).toBeNull();
      expect(interaction.source).toBe("knowledge:embedding");
      expect(interaction.type).toBe("openai:embeddings");
    });
  });

  describe("getSessions last-interaction preview and claudeCodeTitle", () => {
    test("returns the last-user-message preview for a session with a single interaction", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "single-interaction-session",
        request: {
          model: "gpt-4",
          messages: [
            {
              role: "user",
              content:
                "This is a meaningful message with more than 20 characters",
            },
          ],
        },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Response",
                refusal: null,
              },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
        },
        type: "openai:chatCompletions",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "single-interaction-session" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].lastUserMessagePreview).toBe(
        "This is a meaningful message with more than 20 characters",
      );
    });

    test("recognizes a Responses-format request (Codex `input`) as the last interaction", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // Codex sends the OpenAI Responses shape: turns live in `input`, not
      // `messages`. The session summary must still surface it so the logs UI can
      // render the real last user message instead of an empty title.
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "codex-responses-session",
        externalAgentId: CODEX_CLIENT_ID,
        request: {
          model: "gpt-5.6-sol",
          input: [
            {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "Hi from codex cli" }],
            },
          ],
        } as unknown as InsertInteraction["request"],
        response: {
          id: "r1",
          object: "response",
          created: Date.now(),
          model: "gpt-5.6-sol",
        } as unknown as InsertInteraction["response"],
        type: "openai:responses",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "codex-responses-session" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].lastUserMessagePreview).toBe("Hi from codex cli");
    });

    test.for(["anthropic:messages", "github-copilot:messages"] as const)(
      "%s session previews use the genuine prompt, not reminders or tool results",
      async (type, { makeAdmin, makeAgent }) => {
        const admin = await makeAdmin();
        const agent = await makeAgent();
        await InteractionModel.create({
          profileId: agent.id,
          sessionId: "claude-native-preview",
          sessionSource: CLAUDE_METADATA_SESSION_SOURCE,
          type,
          request: {
            model: "claude-haiku-4.5",
            max_tokens: 32,
            messages: [
              { role: "user", content: "Find the failing test" },
              {
                role: "assistant",
                content: [
                  {
                    type: "tool_use",
                    id: "call_read",
                    name: "read",
                    input: {},
                  },
                ],
              },
              {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: "call_read",
                    content: "File contents",
                  },
                  {
                    type: "text",
                    text: "<system-reminder>Use the task list.</system-reminder>",
                  },
                ],
              },
            ],
          } as InsertInteraction["request"],
          response: {
            id: "msg_preview",
            type: "message",
            role: "assistant",
            model: "claude-haiku-4.5",
            content: [{ type: "text", text: "OK" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 1 },
          } as InsertInteraction["response"],
        });
        const sessions = await InteractionModel.getSessions(
          { limit: 100, offset: 0 },
          admin.id,
          true,
          { sessionId: "claude-native-preview" },
        );
        expect(sessions.data).toHaveLength(1);
        expect(sessions.data[0].lastUserMessagePreview).toBe(
          "Find the failing test",
        );
      },
    );

    test("shows a Copilot CLI session by the person's prompt, not the notes Copilot adds", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({ name: "Agent" });
      const text = (value: string) => [{ type: "input_text", text: value }];
      // Copilot opens each user message with a datetime line, and sends its
      // deferred-tools reminder and background-agent notices as user messages
      // after the person's prompt.
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "copilot-responses-session",
        externalAgentId: COPILOT_CLI_CLIENT_ID,
        request: {
          model: "gpt-6.1-sol",
          input: [
            { type: "message", role: "system", content: "You are Copilot." },
            {
              type: "message",
              role: "user",
              content: text(
                "<current_datetime>2026-11-01T00:42:10.436+04:00</current_datetime>\n\nUse the task tool to start a subagent.",
              ),
            },
            {
              type: "message",
              role: "user",
              content: text(
                "<system_reminder>\nIMPORTANT: The tools listed below are deferred.\n</system_reminder>",
              ),
            },
            {
              type: "function_call",
              call_id: "c1",
              name: "task",
              arguments: "{}",
            },
            { type: "function_call_output", call_id: "c1", output: "done" },
            {
              role: "user",
              content: text(
                '<system_notification>\nAgent "pwd-runner" (task) has finished processing and is now idle.\n</system_notification>',
              ),
            },
          ],
        } as unknown as InsertInteraction["request"],
        response: {
          id: "r1",
          object: "response",
          created: Date.now(),
          model: "gpt-6.1-sol",
        } as unknown as InsertInteraction["response"],
        type: "github-copilot:responses",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "copilot-responses-session" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].lastUserMessagePreview).toBe(
        "Use the task tool to start a subagent.",
      );
    });

    test.for([
      {
        name: "a Copilot CLI prompt with an attached image",
        parts: [
          {
            type: "input_text",
            text: '<current_datetime>2026-11-01T02:00:40.896+04:00</current_datetime>\n\nRun "echo appa-publish --target staging" in the shell.',
          },
          {
            type: "input_text",
            text: "Image file at path C:\\Users\\mark\\AppData\\Local\\Temp\\copilot-image-c552fb.png",
          },
          {
            type: "input_image",
            image_url: "data:image/png;base64,iVBORw0KGgo=",
            detail: "auto",
          },
        ],
        expected: 'Run "echo appa-publish --target staging" in the shell.',
      },
      {
        name: "a prompt followed by an image without a label",
        parts: [
          { type: "input_text", text: "What does this screenshot show?" },
          {
            type: "input_image",
            image_url: "data:image/png;base64,iVBORw0KGgo=",
          },
        ],
        expected: "What does this screenshot show?",
      },
    ])(
      "names a session by $name, not by an attachment's label",
      async ({ parts, expected }, { makeAdmin, makeAgent }) => {
        const admin = await makeAdmin();
        const agent = await makeAgent({ name: "Agent" });
        await InteractionModel.create({
          profileId: agent.id,
          sessionId: "responses-attachment-session",
          externalAgentId: COPILOT_CLI_CLIENT_ID,
          request: {
            model: "gpt-6.1-sol",
            input: [{ type: "message", role: "user", content: parts }],
          } as unknown as InsertInteraction["request"],
          response: {
            id: "r1",
            object: "response",
            created: Date.now(),
            model: "gpt-6.1-sol",
          } as unknown as InsertInteraction["response"],
          type: "github-copilot:responses",
        });

        const sessions = await InteractionModel.getSessions(
          { limit: 100, offset: 0 },
          admin.id,
          true,
          { sessionId: "responses-attachment-session" },
        );

        expect(sessions.data[0].lastUserMessagePreview).toBe(expected);
      },
    );

    test("skips prompt suggestion generator requests when deriving the preview", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // First: a real user request (should drive the preview)
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "session-with-prompt-suggestion",
        request: {
          model: "gpt-4",
          messages: [
            {
              role: "user",
              content:
                "This is a real user question that should be shown as last request",
            },
          ],
        },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Second: a prompt suggestion request (should be skipped)
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "session-with-prompt-suggestion",
        request: {
          model: "gpt-4",
          messages: [
            {
              role: "user",
              content:
                "You are a prompt suggestion generator. Generate suggestions.",
            },
          ],
        },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now() + 1000,
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "session-with-prompt-suggestion" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].lastUserMessagePreview).toContain(
        "real user question",
      );
    });

    test("skips title generation requests when deriving the preview", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // First: a real user request
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "session-with-title-gen",
        request: {
          model: "gpt-4",
          messages: [
            {
              role: "user",
              content:
                "This is a real question about programming that should appear",
            },
          ],
        },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Second: a title generation request (should be skipped for the preview)
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "session-with-title-gen",
        request: {
          model: "gpt-4",
          messages: [
            {
              role: "user",
              content: "Please write a 5-10 word title for this conversation.",
            },
          ],
        },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now() + 1000,
          model: "gpt-4",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "My Generated Title Here",
                refusal: null,
              },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
        },
        type: "openai:chatCompletions",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "session-with-title-gen" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].lastUserMessagePreview).toContain(
        "real question",
      );
    });

    test("extracts claudeCodeTitle from title generation response", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // Real request
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "session-with-claude-title",
        request: {
          model: "claude-3-5-sonnet",
          messages: [
            {
              role: "user",
              content: "Help me write a Python script for data analysis",
            },
          ],
        },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "claude-3-5-sonnet",
          choices: [],
        },
        type: "anthropic:messages",
      });

      // Title generation request with response containing the title
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "session-with-claude-title",
        request: {
          model: "claude-3-5-sonnet",
          messages: [
            {
              role: "user",
              content:
                "Please write a 5-10 word title summarizing this conversation.",
            },
          ],
        },
        response: {
          id: "msg_title",
          content: [{ type: "text", text: "Python Data Analysis Script Help" }],
          model: "claude-3-5-sonnet",
          role: "assistant",
          stop_reason: "end_turn",
          stop_sequence: null,
          type: "message",
          usage: { input_tokens: 100, output_tokens: 10 },
        },
        type: "anthropic:messages",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "session-with-claude-title" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].claudeCodeTitle).toBe(
        "Python Data Analysis Script Help",
      );
    });

    test("handles title generation request with malformed response (no text)", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // Real request (should drive the preview)
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "session-malformed-title",
        request: {
          model: "claude-3-5-sonnet",
          messages: [
            {
              role: "user",
              content: "Help me write a Python script for data analysis",
            },
          ],
        },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "claude-3-5-sonnet",
          choices: [],
        },
        type: "anthropic:messages",
      });

      // Title generation request with malformed response (missing text)
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "session-malformed-title",
        request: {
          model: "claude-3-5-sonnet",
          messages: [
            {
              role: "user",
              content:
                "Please write a 5-10 word title summarizing this conversation.",
            },
          ],
        },
        response: {
          id: "msg_title",
          content: [], // Empty content array - no text
          model: "claude-3-5-sonnet",
          role: "assistant",
          stop_reason: "end_turn",
          stop_sequence: null,
          type: "message",
          usage: { input_tokens: 100, output_tokens: 0 },
        },
        type: "anthropic:messages",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "session-malformed-title" },
      );

      expect(sessions.data).toHaveLength(1);
      // Should have the main interaction's preview but null for title
      expect(sessions.data[0].lastUserMessagePreview).not.toBeNull();
      expect(sessions.data[0].claudeCodeTitle).toBeNull();
    });

    test("returns a preview even for short messages", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // Short message - should still be returned
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "short-session",
        request: {
          model: "gpt-4",
          messages: [{ role: "user", content: "hi" }],
        },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "short-session" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].lastUserMessagePreview).toBe("hi");
    });

    test("returns a preview for Gemini format (contents[].parts[].text)", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // Gemini format uses contents[] with parts[] instead of messages[]
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "gemini-session",
        request: {
          contents: [
            {
              role: "user",
              parts: [{ text: "123" }],
            },
          ],
          systemInstruction: {
            parts: [{ text: "You are a helpful AI assistant." }],
          },
          generationConfig: {},
        },
        response: {
          candidates: [
            {
              content: { role: "model", parts: [{ text: "Hello!" }] },
              finishReason: "STOP",
              index: 0,
            },
          ],
          modelVersion: "gemini-2.5-pro",
        },
        type: "gemini:generateContent",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "gemini-session" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].lastUserMessagePreview).toBe("123");
    });

    test("returns a descriptive preview for Gemini with image-only content (no text)", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // Gemini request with only image data (no text parts)
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "gemini-image-session",
        request: {
          contents: [
            {
              role: "user",
              parts: [
                {
                  inlineData: {
                    mimeType: "image/png",
                    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
                  },
                },
              ],
            },
          ],
        },
        response: {
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "I see an image" }],
              },
              finishReason: "STOP",
              index: 0,
            },
          ],
          modelVersion: "gemini-2.5-pro",
        },
        type: "gemini:generateContent",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "gemini-image-session" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].lastUserMessagePreview).toBe("[image/png data]");
    });

    test("returns a descriptive preview for Gemini with function response (tool result)", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // Gemini request with function response (common in agentic workflows)
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "gemini-function-session",
        request: {
          contents: [
            {
              role: "user",
              parts: [{ text: "Search for weather" }],
            },
            {
              role: "model",
              parts: [
                {
                  functionCall: {
                    name: "get_weather",
                    args: { location: "New York" },
                  },
                },
              ],
            },
            {
              role: "user",
              parts: [
                {
                  functionResponse: {
                    name: "get_weather",
                    response: { temperature: 72, condition: "sunny" },
                  },
                },
              ],
            },
          ],
        },
        response: {
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "The weather in New York is sunny at 72°F" }],
              },
              finishReason: "STOP",
              index: 0,
            },
          ],
          modelVersion: "gemini-2.5-pro",
        },
        type: "gemini:generateContent",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "gemini-function-session" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].lastUserMessagePreview).toBe(
        "[Function response: get_weather]",
      );
    });

    test("handles single interactions without sessionId (null session)", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      const interaction = await InteractionModel.create({
        profileId: agent.id,
        // No sessionId - this is a single interaction
        request: {
          model: "gpt-4",
          messages: [
            {
              role: "user",
              content: "This is a standalone interaction without a session ID",
            },
          ],
        },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
      );

      // Find our session (identified by interactionId since sessionId is null)
      const ourSession = sessions.data.find(
        (s) => s.interactionId === interaction.id,
      );
      expect(ourSession).toBeDefined();
      expect(ourSession?.sessionId).toBeNull();
      expect(ourSession?.interactionId).toBe(interaction.id);
      expect(ourSession?.lastUserMessagePreview).toBe(
        "This is a standalone interaction without a session ID",
      );
    });
  });

  describe("getSessions windowed sampling of long sessions", () => {
    const userTurn = (text: string) => ({
      model: "claude-3-5-sonnet",
      messages: [{ role: "user", content: text }],
    });
    const emptyResponse: InteractionResponse = {
      id: "msg_x",
      content: [],
      model: "claude-3-5-sonnet",
      role: "assistant",
      stop_reason: "end_turn",
      stop_sequence: null,
      type: "message",
      usage: { input_tokens: 1, output_tokens: 1 },
    };

    test("previews the newest turn of a session far longer than the sampling window", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      for (let turn = 1; turn <= 12; turn++) {
        await InteractionModel.create({
          profileId: agent.id,
          sessionId: "long-session",
          request: userTurn(`turn ${turn}`),
          response: emptyResponse,
          type: "anthropic:messages",
        });
      }

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "long-session" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].lastUserMessagePreview).toBe("turn 12");
    });

    test("finds the title of a long session, which Claude Code generates at its start", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // Claude Code asks for a title once, on the session's first turn.
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "long-titled-session",
        request: userTurn(
          "Please write a 5-10 word title summarizing this conversation.",
        ),
        response: {
          ...emptyResponse,
          content: [{ type: "text", text: "Refactoring The Session List" }],
        },
        type: "anthropic:messages",
      });
      // Enough turns to bury that first call well outside a newest-only window.
      for (let turn = 1; turn <= 25; turn++) {
        await InteractionModel.create({
          profileId: agent.id,
          sessionId: "long-titled-session",
          request: userTurn(`turn ${turn}`),
          response: emptyResponse,
          type: "anthropic:messages",
        });
      }

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "long-titled-session" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].claudeCodeTitle).toBe(
        "Refactoring The Session List",
      );
      expect(sessions.data[0].lastUserMessagePreview).toBe("turn 25");
    });

    test("previews a session whose only real turn sits between scaffolding at both ends", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // Both sampling windows land on scaffolding, so the real turn is only
      // reachable by re-reading the session at the deeper fallback depth.
      const scaffolding = [
        "Please write a 5-10 word title summarizing this conversation.",
        "You are a prompt suggestion generator.",
        "You are a prompt suggestion generator.",
      ];
      for (const text of scaffolding) {
        await InteractionModel.create({
          profileId: agent.id,
          sessionId: "buried-turn-session",
          request: userTurn(text),
          response: emptyResponse,
          type: "anthropic:messages",
        });
      }
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "buried-turn-session",
        request: userTurn("the only real question in this session"),
        response: emptyResponse,
        type: "anthropic:messages",
      });
      for (const text of scaffolding) {
        await InteractionModel.create({
          profileId: agent.id,
          sessionId: "buried-turn-session",
          request: userTurn(text),
          response: emptyResponse,
          type: "anthropic:messages",
        });
      }

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "buried-turn-session" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].lastUserMessagePreview).toBe(
        "the only real question in this session",
      );
    });
  });

  describe("existsByRunId", () => {
    test("returns false when no interaction has the execution id", async () => {
      const exists = await InteractionModel.existsByRunId(
        "non-existent-exec-id",
      );
      expect(exists).toBe(false);
    });

    test("returns true when an interaction has the execution id", async () => {
      await InteractionModel.create({
        profileId,
        runId: "test-exec-123",
        request: {
          model: "gpt-4",
          messages: [{ role: "user", content: "Hello" }],
        },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const exists = await InteractionModel.existsByRunId("test-exec-123");
      expect(exists).toBe(true);
    });

    test("returns true when multiple interactions share the execution id", async () => {
      await InteractionModel.create({
        profileId,
        runId: "shared-exec-id",
        request: {
          model: "gpt-4",
          messages: [{ role: "user", content: "First" }],
        },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await InteractionModel.create({
        profileId,
        runId: "shared-exec-id",
        request: {
          model: "gpt-4",
          messages: [{ role: "user", content: "Second" }],
        },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const exists = await InteractionModel.existsByRunId("shared-exec-id");
      expect(exists).toBe(true);
    });
  });

  describe("getUniqueUserIds", () => {
    test("returns unique users ordered by activity", async ({
      makeAdmin,
      makeUser,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const user1 = await makeUser({ name: "Zulu Most Active" });
      const user2 = await makeUser({ name: "Alpha Less Active" });

      const agent = await makeAgent({
        name: "Agent",
      });

      // Create interactions for both users
      await InteractionModel.create({
        profileId: agent.id,
        userId: user1.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await InteractionModel.create({
        profileId: agent.id,
        userId: user2.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Create another interaction for user1 (should not duplicate in result)
      await InteractionModel.create({
        profileId: agent.id,
        userId: user1.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r3",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const userIds = await InteractionModel.getUniqueUserIds({
        requestingUserId: admin.id,
        isAgentAdmin: true,
      });

      expect(userIds).toHaveLength(2);
      expect(userIds.map((u) => u.name)).toEqual([
        "Zulu Most Active",
        "Alpha Less Active",
      ]);
      expect(userIds.every((u) => u.id && u.name)).toBe(true);
    });

    test("excludes interactions without userId", async ({
      makeAdmin,
      makeUser,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const user = await makeUser({ name: "Test User" });

      const agent = await makeAgent({
        name: "Agent",
      });

      // Interaction with userId
      await InteractionModel.create({
        profileId: agent.id,
        userId: user.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Interaction without userId
      await InteractionModel.create({
        profileId: agent.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      const userIds = await InteractionModel.getUniqueUserIds({
        requestingUserId: admin.id,
        isAgentAdmin: true,
      });

      expect(userIds).toHaveLength(1);
      expect(userIds[0].name).toBe("Test User");
    });

    test("respects access control for non-admin users", async ({
      makeUser,
      makeAdmin,
      makeOrganization,
      makeMember,
      makeTeam,
      makeAgent,
    }) => {
      const user = await makeUser({ name: "Regular User" });
      const otherUser = await makeUser({ name: "Other User" });
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });
      await makeMember(otherUser.id, org.id);
      await makeMember(user.id, org.id);

      const team = await makeTeam(org.id, admin.id);
      await TeamModel.addMember(team.id, user.id);

      const accessibleAgent = await makeAgent({
        organizationId: org.id,
        name: "Accessible Agent",
        access: { teams: [team.id] },
      });
      const orgWideAgent = await makeAgent({
        organizationId: org.id,
        name: "Org-Wide Agent",
      });

      // Interaction for team-scoped agent with otherUser
      await InteractionModel.create({
        profileId: accessibleAgent.id,
        userId: otherUser.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Interaction for org-wide agent with admin
      await InteractionModel.create({
        profileId: orgWideAgent.id,
        userId: admin.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // User sees userIds from both team-scoped and org-wide agent interactions
      const userIds = await InteractionModel.getUniqueUserIds({
        requestingUserId: user.id,
        isAgentAdmin: false,
      });

      expect(userIds).toHaveLength(2);
    });
  });

  describe("log filter values", () => {
    const seed = (row: { profileId: string; externalAgentId?: string }) =>
      db.insert(schema.interactionsTable).values({
        ...row,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r",
          object: "chat.completion",
          created: 0,
          model: "gpt-4",
          choices: [],
        } as InteractionResponse,
        type: "openai:chatCompletions",
      });

    test("external agent ids are the organization's distinct ids, ascending", async ({
      makeAgent,
      makeOrganization,
    }) => {
      const org = await makeOrganization();
      const otherOrg = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const otherAgent = await makeAgent({ organizationId: otherOrg.id });

      for (const externalAgentId of ["zeta", "alpha", "zeta", "mid", "alpha"]) {
        await seed({ profileId: agent.id, externalAgentId });
      }
      await seed({ profileId: agent.id });
      await seed({ profileId: otherAgent.id, externalAgentId: "beta" });
      await seed({ profileId: otherAgent.id, externalAgentId: "omega" });

      const ids = await InteractionModel.getUniqueExternalAgentIds({
        organizationId: org.id,
      });

      expect(ids.map((entry) => entry.id)).toEqual(["alpha", "mid", "zeta"]);
    });
  });

  describe("preserves interactions when profile is deleted", () => {
    test("interaction is preserved with null profileId when profile is deleted", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent To Delete",
      });

      // Create an interaction for the agent
      const interaction = await InteractionModel.create({
        profileId: agent.id,
        request: {
          model: "gpt-4",
          messages: [{ role: "user", content: "Hello" }],
        },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Hi there",
                refusal: null,
              },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
        },
        type: "openai:chatCompletions",
      });

      // Delete the agent
      await AgentModel.delete(agent.id);

      // Admin should still be able to see the interaction with null profileId
      const found = await InteractionModel.findById(
        interaction.id,
        admin.id,
        true,
      );

      expect(found).toBeDefined();
      expect(found?.id).toBe(interaction.id);
      expect(found?.profileId).toBeNull();
    });

    test("non-admin cannot see interaction with deleted profile (null profileId)", async ({
      makeUser,
      makeAdmin,
      makeOrganization,
      makeMember,
      makeTeam,
      makeAgent,
    }) => {
      const user = await makeUser();
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });
      await makeMember(user.id, org.id);

      // Give user access to the team
      const team = await makeTeam(org.id, admin.id);
      await TeamModel.addMember(team.id, user.id);

      const agent = await makeAgent({
        organizationId: org.id,
        name: "Agent To Delete",
        access: { teams: [team.id] },
      });

      // Create an interaction for the agent
      const interaction = await InteractionModel.create({
        profileId: agent.id,
        request: {
          model: "gpt-4",
          messages: [{ role: "user", content: "Hello" }],
        },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // User can see interaction before agent deletion
      const beforeDelete = await InteractionModel.findById(
        interaction.id,
        user.id,
        false,
      );
      expect(beforeDelete).not.toBeNull();

      // Delete the agent
      await AgentModel.delete(agent.id);

      // Non-admin should NOT see the interaction with null profileId
      const afterDelete = await InteractionModel.findById(
        interaction.id,
        user.id,
        false,
      );
      expect(afterDelete).toBeNull();

      // But admin should still see it
      const adminView = await InteractionModel.findById(
        interaction.id,
        admin.id,
        true,
      );
      expect(adminView).not.toBeNull();
      expect(adminView?.profileId).toBeNull();
    });

    test("getSessions includes sessions with deleted profiles for admin", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent To Delete",
      });

      // Create an interaction with session
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: "session-to-preserve",
        request: {
          model: "gpt-4",
          messages: [{ role: "user", content: "Session message" }],
        },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Delete the agent
      await AgentModel.delete(agent.id);

      // Admin should see the session with null profileId
      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "session-to-preserve" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].sessionId).toBe("session-to-preserve");
      expect(sessions.data[0].profileId).toBeNull();
    });

    test("findAllPaginated includes interactions with deleted profiles for admin", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agentToDelete = await makeAgent({
        name: "Agent To Delete",
      });
      const agentToKeep = await makeAgent({
        name: "Agent To Keep",
      });

      // Create interactions for both agents
      await InteractionModel.create({
        profileId: agentToDelete.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await InteractionModel.create({
        profileId: agentToKeep.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      // Delete one agent
      await AgentModel.delete(agentToDelete.id);

      // Admin should see both interactions
      const interactions = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
      );

      expect(interactions.data).toHaveLength(2);

      const deletedProfileInteraction = interactions.data.find(
        (i) => i.profileId === null,
      );
      const existingProfileInteraction = interactions.data.find(
        (i) => i.profileId === agentToKeep.id,
      );

      expect(deletedProfileInteraction).toBeDefined();
      expect(existingProfileInteraction).toBeDefined();
    });

    test("findAllPaginated resolves external agent labels after profile deletion", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Deleted External Agent",
      });

      await InteractionModel.create({
        profileId: agent.id,
        externalAgentId: agent.id,
        request: { model: "gpt-4", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await AgentModel.delete(agent.id);

      const interactions = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { externalAgentId: agent.id },
      );

      expect(interactions.data).toHaveLength(1);
      const [interaction] =
        interactions.data as ((typeof interactions.data)[number] & {
          externalAgentIdLabel: string | null;
        })[];
      expect(interaction.profileId).toBeNull();
      expect(interaction.externalAgentIdLabel).toBe(agent.name);
    });
  });

  describe("updateUsageAfterInteraction", () => {
    test("only OAuth credentials accrue application limits", async ({
      makeAgent,
      makeUser,
    }) => {
      const agent = await makeAgent();
      const user = await makeUser();
      const appId = crypto.randomUUID();
      const limit = await LimitModel.create({
        entityType: "llm_oauth_client",
        entityId: appId,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
      });
      const write = (
        authMethod:
          | "internal"
          | "virtual_key"
          | "oauth_client_credentials"
          | "oauth_user",
      ) =>
        InteractionModel.create({
          profileId: agent.id,
          authenticatedAppId: appId,
          authenticatedAppName: "Synthetic application",
          userId: authMethod === "oauth_user" ? user.id : undefined,
          authMethod,
          model: "gpt-4o",
          inputTokens: 100,
          inputTokensEstimated: true,
          outputTokens: 0,
          request: { model: "gpt-4o", messages: [] },
          response: { error: "Synthetic pool member timeout" },
          type: "openai:chatCompletions",
        });
      const usage = async () =>
        (await LimitModel.getModelUsageBreakdowns([limit.id])).get(limit.id);
      for (const authMethod of ["internal", "virtual_key"] as const) {
        const audit = await write(authMethod);
        await drainBackgroundWork();
        expect(audit.authenticatedAppId).toBe(appId);
        expect(await usage()).toMatchObject([{ tokensIn: 0, tokensOut: 0 }]);
      }
      await write("oauth_client_credentials");
      await drainBackgroundWork();
      expect(await usage()).toMatchObject([{ tokensIn: 100, tokensOut: 0 }]);
      await write("oauth_user");
      await drainBackgroundWork();
      expect(await usage()).toMatchObject([{ tokensIn: 200, tokensOut: 0 }]);
    });

    test("updates user limit usage when interaction has userId", async ({
      makeAgent,
      makeUser,
    }) => {
      const agent = await makeAgent();
      const user = await makeUser();

      const userLimit = await LimitModel.create({
        entityType: "user",
        entityId: user.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
      });

      await InteractionModel.create({
        profileId: agent.id,
        userId: user.id,
        model: "gpt-4o",
        inputTokens: 100,
        outputTokens: 200,
        request: { model: "gpt-4o", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4o",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await drainBackgroundWork();

      const usage =
        (await LimitModel.getModelUsageBreakdowns([userLimit.id])).get(
          userLimit.id,
        ) ?? [];
      expect(usage).toHaveLength(1);
      expect(usage[0].model).toBe("gpt-4o");
      expect(usage[0].tokensIn).toBe(100);
      expect(usage[0].tokensOut).toBe(200);
    });

    test("skips limit accumulation for subscription-billed interactions", async ({
      makeAgent,
      makeUser,
    }) => {
      const agent = await makeAgent();
      const user = await makeUser();

      const userLimit = await LimitModel.create({
        entityType: "user",
        entityId: user.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
      });

      await InteractionModel.create({
        profileId: agent.id,
        userId: user.id,
        model: "gpt-4o",
        billingMode: "subscription",
        inputTokens: 100,
        outputTokens: 200,
        request: { model: "gpt-4o", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4o",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await drainBackgroundWork();

      // Subscription usage costs the org $0 and must not burn down the limit
      let usage =
        (await LimitModel.getModelUsageBreakdowns([userLimit.id])).get(
          userLimit.id,
        ) ?? [];
      expect(usage).toHaveLength(1);
      expect(usage[0].tokensIn).toBe(0);
      expect(usage[0].tokensOut).toBe(0);

      // A metered interaction on the same limit still accrues
      await InteractionModel.create({
        profileId: agent.id,
        userId: user.id,
        model: "gpt-4o",
        billingMode: "metered",
        inputTokens: 10,
        outputTokens: 20,
        request: { model: "gpt-4o", messages: [] },
        response: {
          id: "r2",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4o",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await drainBackgroundWork();

      usage =
        (await LimitModel.getModelUsageBreakdowns([userLimit.id])).get(
          userLimit.id,
        ) ?? [];
      expect(usage).toHaveLength(1);
      expect(usage[0].tokensIn).toBe(10);
      expect(usage[0].tokensOut).toBe(20);
    });

    test("updates virtual_key limit usage when interaction has virtualKeyId", async ({
      makeAgent,
      makeOrganization,
      makeVirtualApiKey,
    }) => {
      const agent = await makeAgent();
      const org = await makeOrganization();
      const virtualKey = await makeVirtualApiKey(org.id);

      const vkLimit = await LimitModel.create({
        entityType: "virtual_key",
        entityId: virtualKey.id,
        limitType: "token_cost",
        limitValue: 5000000,
        model: ["gpt-4o"],
      });

      await InteractionModel.create({
        profileId: agent.id,
        virtualKeyId: virtualKey.id,
        model: "gpt-4o",
        inputTokens: 50,
        outputTokens: 100,
        request: { model: "gpt-4o", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4o",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await drainBackgroundWork();

      const usage =
        (await LimitModel.getModelUsageBreakdowns([vkLimit.id])).get(
          vkLimit.id,
        ) ?? [];
      expect(usage).toHaveLength(1);
      expect(usage[0].model).toBe("gpt-4o");
      expect(usage[0].tokensIn).toBe(50);
      expect(usage[0].tokensOut).toBe(100);
    });

    test("updates both user AND virtual_key limits when both present", async ({
      makeAgent,
      makeUser,
      makeOrganization,
      makeMember,
      makeVirtualApiKey,
    }) => {
      const agent = await makeAgent();
      const user = await makeUser();
      const org = await makeOrganization();
      await makeMember(user.id, org.id);
      const virtualKey = await makeVirtualApiKey(org.id);

      const userLimit = await LimitModel.create({
        entityType: "user",
        entityId: user.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
      });

      const vkLimit = await LimitModel.create({
        entityType: "virtual_key",
        entityId: virtualKey.id,
        limitType: "token_cost",
        limitValue: 5000000,
        model: ["gpt-4o"],
      });

      await InteractionModel.create({
        profileId: agent.id,
        userId: user.id,
        virtualKeyId: virtualKey.id,
        model: "gpt-4o",
        inputTokens: 75,
        outputTokens: 150,
        request: { model: "gpt-4o", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4o",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await drainBackgroundWork();

      const userUsage =
        (await LimitModel.getModelUsageBreakdowns([userLimit.id])).get(
          userLimit.id,
        ) ?? [];
      expect(userUsage).toHaveLength(1);
      expect(userUsage[0].tokensIn).toBe(75);
      expect(userUsage[0].tokensOut).toBe(150);

      const vkUsage =
        (await LimitModel.getModelUsageBreakdowns([vkLimit.id])).get(
          vkLimit.id,
        ) ?? [];
      expect(vkUsage).toHaveLength(1);
      expect(vkUsage[0].tokensIn).toBe(75);
      expect(vkUsage[0].tokensOut).toBe(150);
    });

    test("still updates agent/team/org limits as before (regression)", async ({
      makeAgent,
      makeOrganization,
      makeMember,
      makeAdmin,
      makeTeam,
      makeTeamMember,
    }) => {
      const org = await makeOrganization();
      const admin = await makeAdmin();
      await makeMember(admin.id, org.id, { role: "admin" });
      const team = await makeTeam(org.id, admin.id);
      const agent = await makeAgent({
        organizationId: org.id,
        access: { teams: [team.id] },
      });
      // Team limits follow the agent's team assignment, not its grants.
      await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
      await makeTeamMember(team.id, admin.id);

      const agentLimit = await LimitModel.create({
        entityType: "agent",
        entityId: agent.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
      });

      const teamLimit = await LimitModel.create({
        entityType: "team",
        entityId: team.id,
        limitType: "token_cost",
        limitValue: 5000000,
        model: ["gpt-4o"],
      });

      const orgLimit = await LimitModel.create({
        entityType: "organization",
        entityId: org.id,
        limitType: "token_cost",
        limitValue: 10000000,
        model: ["gpt-4o"],
      });

      await InteractionModel.create({
        profileId: agent.id,
        userId: admin.id,
        model: "gpt-4o",
        inputTokens: 80,
        outputTokens: 160,
        request: { model: "gpt-4o", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4o",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await drainBackgroundWork();

      const agentUsage =
        (await LimitModel.getModelUsageBreakdowns([agentLimit.id])).get(
          agentLimit.id,
        ) ?? [];
      expect(agentUsage).toHaveLength(1);
      expect(agentUsage[0].tokensIn).toBe(80);
      expect(agentUsage[0].tokensOut).toBe(160);

      const teamUsage =
        (await LimitModel.getModelUsageBreakdowns([teamLimit.id])).get(
          teamLimit.id,
        ) ?? [];
      expect(teamUsage).toHaveLength(1);
      expect(teamUsage[0].tokensIn).toBe(80);

      const orgUsage =
        (await LimitModel.getModelUsageBreakdowns([orgLimit.id])).get(
          orgLimit.id,
        ) ?? [];
      expect(orgUsage).toHaveLength(1);
      expect(orgUsage[0].tokensIn).toBe(80);
    });

    test("updates team all-models limit via interaction flow", async ({
      makeAgent,
      makeOrganization,
      makeMember,
      makeAdmin,
      makeTeam,
      makeTeamMember,
    }) => {
      const org = await makeOrganization();
      const admin = await makeAdmin();
      await makeMember(admin.id, org.id, { role: "admin" });
      const team = await makeTeam(org.id, admin.id);
      const agent = await makeAgent({
        organizationId: org.id,
        access: { teams: [team.id] },
      });

      // Also assign via agent_team table (like production)
      await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
      await makeTeamMember(team.id, admin.id);

      const teamLimit = await LimitModel.create({
        entityType: "team",
        entityId: team.id,
        limitType: "token_cost",
        limitValue: 5000000,
        model: null, // all-models
      });

      await InteractionModel.create({
        profileId: agent.id,
        userId: admin.id,
        model: "gpt-4o",
        inputTokens: 80,
        outputTokens: 160,
        request: { model: "gpt-4o", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4o",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await drainBackgroundWork();

      const teamUsage =
        (await LimitModel.getModelUsageBreakdowns([teamLimit.id])).get(
          teamLimit.id,
        ) ?? [];
      expect(teamUsage).toHaveLength(1);
      expect(teamUsage[0].tokensIn).toBe(80);
      expect(teamUsage[0].tokensOut).toBe(160);
    });

    test("updates team all-models limit with multiple teams", async ({
      makeAgent,
      makeOrganization,
      makeMember,
      makeAdmin,
      makeTeam,
      makeTeamMember,
    }) => {
      const org = await makeOrganization();
      const admin = await makeAdmin();
      await makeMember(admin.id, org.id, { role: "admin" });
      const team1 = await makeTeam(org.id, admin.id);
      const team2 = await makeTeam(org.id, admin.id);
      const agent = await makeAgent({
        organizationId: org.id,
        access: { teams: [team1.id, team2.id] },
      });

      // Assign to both teams
      await AgentTeamModel.assignTeamsToAgent(agent.id, [team1.id, team2.id]);
      await makeTeamMember(team1.id, admin.id);
      await makeTeamMember(team2.id, admin.id);

      // Create all-models limit for ONLY team1
      const team1Limit = await LimitModel.create({
        entityType: "team",
        entityId: team1.id,
        limitType: "token_cost",
        limitValue: 5000000,
        model: null, // all-models
      });

      // Create specific model limit for team2
      const team2Limit = await LimitModel.create({
        entityType: "team",
        entityId: team2.id,
        limitType: "token_cost",
        limitValue: 5000000,
        model: ["gpt-4o"],
      });

      await InteractionModel.create({
        profileId: agent.id,
        userId: admin.id,
        model: "gpt-4o",
        inputTokens: 100,
        outputTokens: 200,
        request: { model: "gpt-4o", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4o",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await drainBackgroundWork();

      // team1 all-models limit should be updated
      const team1Usage =
        (await LimitModel.getModelUsageBreakdowns([team1Limit.id])).get(
          team1Limit.id,
        ) ?? [];
      expect(team1Usage).toHaveLength(1);
      expect(team1Usage[0].tokensIn).toBe(100);
      expect(team1Usage[0].tokensOut).toBe(200);

      // team2 specific-model limit should also be updated
      const team2Usage =
        (await LimitModel.getModelUsageBreakdowns([team2Limit.id])).get(
          team2Limit.id,
        ) ?? [];
      expect(team2Usage).toHaveLength(1);
      expect(team2Usage[0].tokensIn).toBe(100);
      expect(team2Usage[0].tokensOut).toBe(200);
    });

    test("handles missing userId and virtualKeyId gracefully", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent();

      await expect(
        InteractionModel.create({
          profileId: agent.id,
          model: "gpt-4o",
          inputTokens: 50,
          outputTokens: 100,
          request: { model: "gpt-4o", messages: [] },
          response: {
            id: "r1",
            object: "chat.completion",
            created: Date.now(),
            model: "gpt-4o",
            choices: [],
          },
          type: "openai:chatCompletions",
        }),
      ).resolves.toBeDefined();
    });

    test("skips update when tokens are zero", async ({
      makeAgent,
      makeUser,
    }) => {
      const agent = await makeAgent();
      const user = await makeUser();

      const userLimit = await LimitModel.create({
        entityType: "user",
        entityId: user.id,
        limitType: "token_cost",
        limitValue: 1000000,
        model: ["gpt-4o"],
      });

      await InteractionModel.create({
        profileId: agent.id,
        userId: user.id,
        model: "gpt-4o",
        inputTokens: 0,
        outputTokens: 0,
        request: { model: "gpt-4o", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4o",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await drainBackgroundWork();

      const usage =
        (await LimitModel.getModelUsageBreakdowns([userLimit.id])).get(
          userLimit.id,
        ) ?? [];
      expect(usage).toHaveLength(1);
      expect(usage[0].tokensIn).toBe(0);
      expect(usage[0].tokensOut).toBe(0);
    });

    test("updates user all-models limit via interaction flow", async ({
      makeAgent,
      makeUser,
    }) => {
      const agent = await makeAgent();
      const user = await makeUser();

      const userLimit = await LimitModel.create({
        entityType: "user",
        entityId: user.id,
        limitType: "token_cost",
        limitValue: 1_000_000,
        model: null, // all-models
      });

      await InteractionModel.create({
        profileId: agent.id,
        userId: user.id,
        model: "gpt-4o",
        inputTokens: 60,
        outputTokens: 120,
        request: { model: "gpt-4o", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4o",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await drainBackgroundWork();

      const usage =
        (await LimitModel.getModelUsageBreakdowns([userLimit.id])).get(
          userLimit.id,
        ) ?? [];
      expect(usage).toHaveLength(1);
      expect(usage[0].model).toBe("gpt-4o");
      expect(usage[0].tokensIn).toBe(60);
      expect(usage[0].tokensOut).toBe(120);
    });

    test("updates virtual_key all-models limit via interaction flow", async ({
      makeAgent,
      makeOrganization,
      makeVirtualApiKey,
    }) => {
      const agent = await makeAgent();
      const org = await makeOrganization();
      const virtualKey = await makeVirtualApiKey(org.id);

      const vkLimit = await LimitModel.create({
        entityType: "virtual_key",
        entityId: virtualKey.id,
        limitType: "token_cost",
        limitValue: 5_000_000,
        model: null, // all-models
      });

      await InteractionModel.create({
        profileId: agent.id,
        virtualKeyId: virtualKey.id,
        model: "gpt-4o",
        inputTokens: 40,
        outputTokens: 80,
        request: { model: "gpt-4o", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4o",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await drainBackgroundWork();

      const usage =
        (await LimitModel.getModelUsageBreakdowns([vkLimit.id])).get(
          vkLimit.id,
        ) ?? [];
      expect(usage).toHaveLength(1);
      expect(usage[0].model).toBe("gpt-4o");
      expect(usage[0].tokensIn).toBe(40);
      expect(usage[0].tokensOut).toBe(80);
    });

    test("updates org all-models limit via interaction flow", async ({
      makeAgent,
      makeOrganization,
      makeAdmin,
      makeTeam,
      makeMember,
    }) => {
      const org = await makeOrganization();
      const admin = await makeAdmin();
      await makeMember(admin.id, org.id, { role: "admin" });
      const team = await makeTeam(org.id, admin.id);
      const agent = await makeAgent({
        organizationId: org.id,
        access: { teams: [team.id] },
      });

      // Assign agent to team via junction table (like production)
      await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);

      const orgLimit = await LimitModel.create({
        entityType: "organization",
        entityId: org.id,
        limitType: "token_cost",
        limitValue: 10_000_000,
        model: null, // all-models
      });

      await InteractionModel.create({
        profileId: agent.id,
        model: "gpt-4o",
        inputTokens: 90,
        outputTokens: 180,
        request: { model: "gpt-4o", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: Date.now(),
          model: "gpt-4o",
          choices: [],
        },
        type: "openai:chatCompletions",
      });

      await drainBackgroundWork();

      const usage =
        (await LimitModel.getModelUsageBreakdowns([orgLimit.id])).get(
          orgLimit.id,
        ) ?? [];
      expect(usage).toHaveLength(1);
      expect(usage[0].model).toBe("gpt-4o");
      expect(usage[0].tokensIn).toBe(90);
      expect(usage[0].tokensOut).toBe(180);
    });

    describe("counter accumulation across limit entities", () => {
      const usageFor = (
        overrides: Partial<InsertInteraction> &
          Pick<InsertInteraction, "profileId">,
      ): InsertInteraction & { id: string } => ({
        id: crypto.randomUUID(),
        model: "gpt-4o",
        request: { model: "gpt-4o", messages: [] },
        response: {
          id: "r1",
          object: "chat.completion",
          created: 0,
          model: "gpt-4o",
          choices: [],
        },
        type: "openai:chatCompletions",
        ...overrides,
      });

      const countersFor = async (limitIds: Record<string, string>) => {
        const rows = await db
          .select({
            limitId: schema.limitModelUsageTable.limitId,
            model: schema.limitModelUsageTable.model,
            tokensIn: schema.limitModelUsageTable.currentUsageTokensIn,
            tokensOut: schema.limitModelUsageTable.currentUsageTokensOut,
          })
          .from(schema.limitModelUsageTable)
          .where(
            inArray(
              schema.limitModelUsageTable.limitId,
              Object.values(limitIds),
            ),
          );
        return Object.fromEntries(
          Object.entries(limitIds).map(([name, limitId]) => [
            name,
            rows
              .filter((row) => row.limitId === limitId)
              .map(({ model, tokensIn, tokensOut }) => ({
                model,
                tokensIn,
                tokensOut,
              }))
              .sort((a, b) => a.model.localeCompare(b.model)),
          ]),
        );
      };

      test("adds tokens to every matching token_cost limit and nothing else", async ({
        makeAgent,
        makeOrganization,
        makeMember,
        makeAdmin,
        makeTeam,
        makeTeamMember,
        makeUser,
        makeVirtualApiKey,
      }) => {
        const org = await makeOrganization();
        const otherOrg = await makeOrganization();
        const admin = await makeAdmin();
        await makeMember(admin.id, org.id, { role: "admin" });
        const team1 = await makeTeam(org.id, admin.id);
        const team2 = await makeTeam(org.id, admin.id);
        const agent = await makeAgent({
          organizationId: org.id,
          access: { teams: [team1.id, team2.id] },
        });
        await AgentTeamModel.assignTeamsToAgent(agent.id, [team1.id, team2.id]);
        const user = await makeUser();
        await makeTeamMember(team1.id, user.id);
        await makeTeamMember(team2.id, user.id);
        const virtualKey = await makeVirtualApiKey(org.id);
        const passthroughKey = await makeVirtualApiKey(org.id);
        const environment = await EnvironmentModel.create({
          organizationId: org.id,
          name: "production",
        });

        const tokenLimit = async (
          entityType: LimitEntityType,
          entityId: string,
          model: string[] | null,
        ) =>
          (
            await LimitModel.create({
              entityType,
              entityId,
              limitType: "token_cost",
              limitValue: 1_000_000,
              model,
            })
          ).id;

        const limits = {
          orgAll: await tokenLimit("organization", org.id, null),
          otherOrgAll: await tokenLimit("organization", otherOrg.id, null),
          team1Listed: await tokenLimit("team", team1.id, [
            "gpt-4o",
            "gpt-4o-mini",
          ]),
          team2All: await tokenLimit("team", team2.id, null),
          agentGpt4o: await tokenLimit("agent", agent.id, ["gpt-4o"]),
          agentOtherModel: await tokenLimit("agent", agent.id, [
            "claude-sonnet",
          ]),
          agentToolCalls: (
            await LimitModel.create({
              entityType: "agent",
              entityId: agent.id,
              limitType: "mcp_server_calls",
              limitValue: 100,
              mcpServerName: "github",
              model: ["gpt-4o"],
            })
          ).id,
          userAll: await tokenLimit("user", user.id, null),
          virtualKeyGpt4o: await tokenLimit("virtual_key", virtualKey.id, [
            "gpt-4o",
          ]),
          passthroughAll: await tokenLimit(
            "virtual_key",
            passthroughKey.id,
            null,
          ),
          environmentGpt4o: await tokenLimit("environment", environment.id, [
            "gpt-4o",
          ]),
        };

        await db
          .update(schema.limitModelUsageTable)
          .set({ updatedAt: new Date(0) })
          .where(eq(schema.limitModelUsageTable.limitId, limits.agentGpt4o));

        const refs = {
          profileId: agent.id,
          userId: user.id,
          virtualKeyId: virtualKey.id,
          passthroughVirtualKeyId: passthroughKey.id,
          environmentId: environment.id,
        };
        await InteractionModel.updateUsageAfterInteraction(
          usageFor({ ...refs, inputTokens: 100, outputTokens: 200 }),
        );
        await InteractionModel.updateUsageAfterInteraction(
          usageFor({ ...refs, inputTokens: 1, outputTokens: 2 }),
        );
        await InteractionModel.updateUsageAfterInteraction(
          usageFor({
            ...refs,
            model: "gpt-4o-mini",
            inputTokens: 10,
            outputTokens: 20,
          }),
        );

        const bothModels = [
          { model: "gpt-4o", tokensIn: 101, tokensOut: 202 },
          { model: "gpt-4o-mini", tokensIn: 10, tokensOut: 20 },
        ];
        const gpt4oOnly = [{ model: "gpt-4o", tokensIn: 101, tokensOut: 202 }];
        expect(await countersFor(limits)).toEqual({
          orgAll: bothModels,
          otherOrgAll: [],
          team1Listed: bothModels,
          team2All: bothModels,
          agentGpt4o: gpt4oOnly,
          agentOtherModel: [
            { model: "claude-sonnet", tokensIn: 0, tokensOut: 0 },
          ],
          agentToolCalls: [],
          userAll: bothModels,
          virtualKeyGpt4o: gpt4oOnly,
          passthroughAll: bothModels,
          environmentGpt4o: gpt4oOnly,
        });

        const [agentRow] = await db
          .select({ updatedAt: schema.limitModelUsageTable.updatedAt })
          .from(schema.limitModelUsageTable)
          .where(eq(schema.limitModelUsageTable.limitId, limits.agentGpt4o));
        expect(agentRow.updatedAt.getTime()).toBeGreaterThan(0);
      });

      test("counts a limit once per entity reference that reaches it", async ({
        makeAgent,
        makeOrganization,
        makeVirtualApiKey,
      }) => {
        const org = await makeOrganization();
        const agent = await makeAgent({ organizationId: org.id });
        const virtualKey = await makeVirtualApiKey(org.id);
        const keyLimit = await LimitModel.create({
          entityType: "virtual_key",
          entityId: virtualKey.id,
          limitType: "token_cost",
          limitValue: 1_000_000,
          model: null,
        });

        await InteractionModel.updateUsageAfterInteraction(
          usageFor({
            profileId: agent.id,
            virtualKeyId: virtualKey.id,
            passthroughVirtualKeyId: virtualKey.id,
            inputTokens: 7,
            outputTokens: 11,
          }),
        );
        await InteractionModel.updateUsageAfterInteraction(
          usageFor({
            profileId: null,
            virtualKeyId: virtualKey.id,
            inputTokens: 1000,
            outputTokens: 1000,
          }),
        );

        expect(await countersFor({ key: keyLimit.id })).toEqual({
          key: [{ model: "gpt-4o", tokensIn: 14, tokensOut: 22 }],
        });
      });

      test("a teamless agent accrues to its own organization", async ({
        makeAgent,
        makeOrganization,
      }) => {
        const org = await makeOrganization();
        const otherOrg = await makeOrganization();
        const agent = await makeAgent({
          organizationId: org.id,
          access: "personal",
        });
        expect(await AgentTeamModel.getTeamsForAgent(agent.id)).toEqual([]);
        const orgLimit = await LimitModel.create({
          entityType: "organization",
          entityId: org.id,
          limitType: "token_cost",
          limitValue: 1_000_000,
          model: null,
        });
        const otherOrgLimit = await LimitModel.create({
          entityType: "organization",
          entityId: otherOrg.id,
          limitType: "token_cost",
          limitValue: 1_000_000,
          model: null,
        });

        await InteractionModel.updateUsageAfterInteraction(
          usageFor({ profileId: agent.id, inputTokens: 3, outputTokens: 5 }),
        );

        expect(
          await countersFor({ org: orgLimit.id, otherOrg: otherOrgLimit.id }),
        ).toEqual({
          org: [{ model: "gpt-4o", tokensIn: 3, tokensOut: 5 }],
          otherOrg: [],
        });
      });

      test("keeps accruing past the 32-bit range", async ({
        makeAgent,
        makeOrganization,
        makeVirtualApiKey,
      }) => {
        const org = await makeOrganization();
        const agent = await makeAgent({
          organizationId: org.id,
          access: "personal",
        });
        const orgLimit = await LimitModel.create({
          entityType: "organization",
          entityId: org.id,
          limitType: "token_cost",
          limitValue: 1_000_000,
          model: null,
        });
        const agentLimit = await LimitModel.create({
          entityType: "agent",
          entityId: agent.id,
          limitType: "token_cost",
          limitValue: 1_000_000,
          model: null,
        });
        const nearInt32Max = 2 ** 31 - 10;
        await db.insert(schema.limitModelUsageTable).values({
          limitId: agentLimit.id,
          model: "gpt-4o",
          currentUsageTokensIn: nearInt32Max,
          currentUsageTokensOut: nearInt32Max,
        });

        await InteractionModel.updateUsageAfterInteraction(
          usageFor({
            profileId: agent.id,
            inputTokens: 100,
            outputTokens: 200,
          }),
        );

        expect(
          await countersFor({ org: orgLimit.id, agent: agentLimit.id }),
        ).toEqual({
          org: [{ model: "gpt-4o", tokensIn: 100, tokensOut: 200 }],
          agent: [
            {
              model: "gpt-4o",
              tokensIn: nearInt32Max + 100,
              tokensOut: nearInt32Max + 200,
            },
          ],
        });

        // Two refs to one key double an increment that alone fits in 32 bits.
        const virtualKey = await makeVirtualApiKey(org.id);
        const keyLimit = await LimitModel.create({
          entityType: "virtual_key",
          entityId: virtualKey.id,
          limitType: "token_cost",
          limitValue: 1_000_000,
          model: null,
        });
        const halfInt32 = 2 ** 30 + 1;
        await InteractionModel.updateUsageAfterInteraction(
          usageFor({
            profileId: agent.id,
            virtualKeyId: virtualKey.id,
            passthroughVirtualKeyId: virtualKey.id,
            inputTokens: halfInt32,
            outputTokens: 1,
          }),
        );

        expect(await countersFor({ key: keyLimit.id })).toEqual({
          key: [{ model: "gpt-4o", tokensIn: 2 * halfInt32, tokensOut: 2 }],
        });
      });
    });
  });

  describe("delta-encoded Claude interactions (read paths)", () => {
    const ANTHROPIC_RESPONSE = {
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: "claude-3-5-sonnet",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    };

    function createClaude(
      agentId: string,
      messages: unknown[],
      opts: { sessionId: string; tools?: unknown[]; createdAt?: Date },
    ) {
      return InteractionModel.create({
        profileId: agentId,
        sessionId: opts.sessionId,
        sessionSource: "claude_code",
        type: "anthropic:messages",
        request: {
          model: "claude-3-5-sonnet",
          max_tokens: 1024,
          messages,
          ...(opts.tools ? { tools: opts.tools } : {}),
        } as unknown as InsertInteraction["request"],
        response:
          ANTHROPIC_RESPONSE as unknown as InsertInteraction["response"],
        ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
      });
    }

    function messagesOf(request: unknown): unknown[] {
      return (request as { messages: unknown[] }).messages;
    }

    beforeEach(() => {
      InteractionDeltaManager.reset();
    });

    test("findAllPaginated returns full requests and classifies requestType on the reconstructed request", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });
      const tools = [
        { name: "Task", description: "spawn subagent", input_schema: {} },
      ];

      const m0 = {
        role: "user",
        content: "kick off a long running task please",
      };
      await createClaude(agent.id, [m0], {
        sessionId: "delta-find-all",
        tools,
      });
      // Continuation whose stored delta is a single short utility-looking message
      // ("count"). On the DELTA alone computeRequestType would say "subagent";
      // on the reconstructed full request (3 messages + Task tool) it is "main".
      const full = [
        m0,
        { role: "assistant", content: "ok" },
        { role: "user", content: "count" },
      ];
      const tip = await createClaude(agent.id, full, {
        sessionId: "delta-find-all",
        tools,
      });

      const result = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { sessionId: "delta-find-all" },
      );

      const tipRow = result.data.find((i) => i.id === tip.id);
      expect(messagesOf(tipRow?.request)).toEqual(full);
      expect(
        (tipRow as { requestType?: string } | undefined)?.requestType,
      ).toBe("main");
    });

    test("findAllPaginated classifies a Claude Desktop web-search request as a subagent", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });
      const sessionId = "desktop-subagent";

      const desktopRequest = (overrides: {
        system: unknown;
        tools: unknown[];
        messages: unknown[];
      }) =>
        ({
          model: "claude-3-5-sonnet",
          max_tokens: 1024,
          ...overrides,
        }) as unknown as InsertInteraction["request"];

      // Main Claude Desktop request: multi-turn, and — unlike Claude Code — its
      // main agent carries NO Task tool. It must still classify as "main".
      const main = await InteractionModel.create({
        profileId: agent.id,
        sessionId,
        sessionSource: "claude_desktop",
        type: "anthropic:messages",
        request: desktopRequest({
          system: [
            {
              type: "text",
              text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
            },
          ],
          tools: [{ name: "Read", description: "read", input_schema: {} }],
          messages: [
            { role: "user", content: "help me research heaters" },
            { role: "assistant", content: "sure" },
            { role: "user", content: "find local prices" },
          ],
        }),
        response:
          ANTHROPIC_RESPONSE as unknown as InsertInteraction["response"],
      });

      // Web-search sub-agent: a fresh thread (new messages[0]), the Agent SDK
      // sub-agent system prompt, a single directive, and no Task tool.
      const sub = await InteractionModel.create({
        profileId: agent.id,
        sessionId,
        sessionSource: "claude_desktop",
        type: "anthropic:messages",
        request: desktopRequest({
          system: [
            {
              type: "text",
              text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
            },
            {
              type: "text",
              text: "You are an assistant for performing a web search tool use",
            },
          ],
          tools: [
            { name: "web_search", description: "search", input_schema: {} },
          ],
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "Perform a web search for the query: waste oil heater prices",
                },
              ],
            },
          ],
        }),
        response:
          ANTHROPIC_RESPONSE as unknown as InsertInteraction["response"],
      });

      const result = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { sessionId },
      );

      const requestTypeOf = (id: string) =>
        (
          result.data.find((i) => i.id === id) as
            | { requestType?: string }
            | undefined
        )?.requestType;

      expect(requestTypeOf(sub.id)).toBe("subagent");
      expect(requestTypeOf(main.id)).toBe("main");
    });

    test("classifies Claude subagent turns carrying metadata.agent_id as subagent and links parallel Claude Desktop title generation to the main session", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Claude Desktop Agent",
      });
      const mainSessionId = "desktop-main-session-123";
      const openingPrompt =
        "Read https://example.com/welcome.md and summarize capabilities.";

      // 1. Parallel completeOneShot title generation arrives FIRST without a sessionId
      //    (or with a separate 1-request fallback CLI sessionId) and includes a
      //    thinking block before the <title>...</title> text block.
      const titleGenBefore = await InteractionModel.create({
        profileId: agent.id,
        sessionId: "fallback-cli-title-session",
        sessionSource: CLAUDE_METADATA_SESSION_SOURCE,
        externalAgentId: CLAUDE_DESKTOP_CLIENT_ID,
        type: "anthropic:messages",
        request: {
          model: "claude-haiku-4-5-20251001",
          max_tokens: 200,
          system: [
            {
              type: "text",
              text: "You write short session titles. Reply with only the tagged fields the prompt asks for.",
            },
          ],
          messages: [
            {
              role: "user",
              content: `You are coming up with a succinct title for an agent chat session based on the initial task description. The user's task description is wrapped in <description> tags below.\n<description>${openingPrompt}</description>`,
            },
          ],
        } as unknown as InsertInteraction["request"],
        response: {
          ...ANTHROPIC_RESPONSE,
          content: [
            {
              type: "thinking",
              thinking: "Let me pick a short title.",
            },
            {
              type: "text",
              text: "<title>Capabilities summary</title>",
            },
          ],
        } as unknown as InsertInteraction["response"],
      });

      // 2. Main session Turn 1 arrives with the same openingPrompt.
      const mainTurn = await InteractionModel.create({
        profileId: agent.id,
        sessionId: mainSessionId,
        sessionSource: CLAUDE_METADATA_SESSION_SOURCE,
        externalAgentId: CLAUDE_DESKTOP_CLIENT_ID,
        type: "anthropic:messages",
        request: {
          model: "claude-haiku-4-5-20251001",
          max_tokens: 1024,
          system: [
            {
              type: "text",
              text: "x-anthropic-billing-header: cc_version=2.1.109.786; cc_entrypoint=local-agent; cch=00000;",
            },
            {
              type: "text",
              text: "You are Claude, an AI assistant created by Anthropic.",
            },
          ],
          tools: [{ name: "Agent", description: "spawn", input_schema: {} }],
          messages: [{ role: "user", content: openingPrompt }],
        } as unknown as InsertInteraction["request"],
        response:
          ANTHROPIC_RESPONSE as unknown as InsertInteraction["response"],
      });

      // 3. In-process Agent subagent turn shares mainSessionId and carries metadata.agent_id
      //    plus multiple turns (tool_use + tool_result).
      const subagentTurn = await InteractionModel.create({
        profileId: agent.id,
        sessionId: mainSessionId,
        sessionSource: CLAUDE_METADATA_SESSION_SOURCE,
        externalAgentId: CLAUDE_DESKTOP_CLIENT_ID,
        type: "anthropic:messages",
        request: {
          model: "claude-haiku-4-5-20251001",
          max_tokens: 1024,
          metadata: {
            agent_id: "subagent-uuid-1",
          },
          system: [
            {
              type: "text",
              text: "x-anthropic-billing-header: cc_version=2.1.109.786; cc_entrypoint=local-agent; cch=00000;",
            },
          ],
          tools: [{ name: "Read", description: "read", input_schema: {} }],
          messages: [
            { role: "user", content: "Inspect repository files" },
            { role: "assistant", content: "Reading..." },
            { role: "user", content: "Done reading" },
          ],
        } as unknown as InsertInteraction["request"],
        response:
          ANTHROPIC_RESPONSE as unknown as InsertInteraction["response"],
      });

      // 4. Built-in Claude Code security monitor sidecar turn shares mainSessionId
      const securityMonitorTurn = await InteractionModel.create({
        profileId: agent.id,
        sessionId: mainSessionId,
        sessionSource: CLAUDE_METADATA_SESSION_SOURCE,
        externalAgentId: CLAUDE_DESKTOP_CLIENT_ID,
        type: "anthropic:messages",
        request: {
          model: "claude-sonnet-5",
          max_tokens: 1024,
          system: [
            {
              type: "text",
              text: "x-anthropic-billing-header: cc_version=2.1.308.96b; cc_entrypoint=claude-desktop-3p;",
            },
            {
              type: "text",
              text: "You are a security monitor for autonomous AI coding agents.",
            },
          ],
          messages: [{ role: "user", content: "<transcript>\n..." }],
        } as unknown as InsertInteraction["request"],
        response:
          ANTHROPIC_RESPONSE as unknown as InsertInteraction["response"],
      });

      // 5. Forked session carrying prior assistant turns must NOT steal mainSessionId's title row
      const forkSessionId = "88888888-9999-4aaa-8bbb-cccccccccccc";
      await InteractionModel.create({
        profileId: agent.id,
        sessionId: forkSessionId,
        sessionSource: CLAUDE_METADATA_SESSION_SOURCE,
        externalAgentId: CLAUDE_DESKTOP_CLIENT_ID,
        type: "anthropic:messages",
        request: {
          model: "claude-haiku-4-5-20251001",
          max_tokens: 1024,
          system: [
            {
              type: "text",
              text: "x-anthropic-billing-header: cc_version=2.1.308.369; cc_entrypoint=claude-desktop-3p;",
            },
          ],
          messages: [
            { role: "user", content: openingPrompt },
            { role: "assistant", content: "Prior parent response" },
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n</system-reminder>\n",
                },
                {
                  type: "text",
                  text: "This is a forked branch. Run echo hello",
                },
              ],
            },
          ],
        } as unknown as InsertInteraction["request"],
        response:
          ANTHROPIC_RESPONSE as unknown as InsertInteraction["response"],
      });

      const paginated = await InteractionModel.findAllPaginated(
        { limit: 100, offset: 0 },
        undefined,
        admin.id,
        true,
        { sessionId: mainSessionId },
      );

      const byId = new Map(
        paginated.data.map((row) => [
          row.id,
          row as { sessionId?: string | null; requestType?: string },
        ]),
      );
      expect(byId.get(titleGenBefore.id)?.sessionId).toBe(mainSessionId);
      expect(byId.get(titleGenBefore.id)?.requestType).toBe("subagent");
      expect(byId.get(mainTurn.id)?.requestType).toBe("main");
      expect(byId.get(subagentTurn.id)?.requestType).toBe("subagent");
      expect(byId.get(securityMonitorTurn.id)?.requestType).toBe("subagent");

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { profileId: agent.id },
      );
      expect(sessions.data).toHaveLength(2);
      const bySessionId = new Map(sessions.data.map((s) => [s.sessionId, s]));
      expect(bySessionId.get(mainSessionId)?.claudeCodeTitle).toBe(
        "Capabilities summary",
      );
      expect(bySessionId.get(mainSessionId)?.lastUserMessagePreview).toBe(
        openingPrompt,
      );
      expect(bySessionId.get(forkSessionId)?.claudeCodeTitle).toBeNull();
      expect(bySessionId.get(forkSessionId)?.lastUserMessagePreview).toBe(
        "This is a forked branch. Run echo hello",
      );
    });

    test("getSessions derives the preview from the fully reconstructed chain, even when ancestors are outside the 20-row window", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Agent",
      });

      // 22 consecutive requests so the head/earliest rows fall outside the
      // 20-row selection window used by getLastInteractionsForSessions.
      // Use strictly increasing createdAt so the tip is unambiguously the most
      // recent row (defaultNow() can tie within the same millisecond under load,
      // which would make the "last main interaction" selection flaky).
      const baseTime = new Date("2020-01-01T00:00:00.000Z").getTime();
      // Every user turn after the head is tool_result-only, so the preview's
      // text can only come from the head row — which sits outside the 20-row
      // window and materializes only through full chain reconstruction. A
      // suffix-only (unreconstructed) request would yield a null preview.
      const headText = "turn 0 — kick things off with enough text";
      const messages: unknown[] = [{ role: "user", content: headText }];
      let tipId = "";
      for (let i = 0; i < 22; i++) {
        if (i > 0) {
          messages.push({ role: "assistant", content: `reply ${i}` });
          messages.push({
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: `tu_${i}`, content: "ok" },
            ],
          });
        }
        const row = await createClaude(agent.id, [...messages], {
          sessionId: "delta-sessions",
          createdAt: new Date(baseTime + i * 1000),
        });
        tipId = row.id;
      }
      const expectedLength = messages.length; // 1 + 21*2 = 43

      // The writes above warmed the delta manager's caches; drop them so the
      // preview provably comes from cold DB reconstruction.
      InteractionDeltaManager.reset();

      const sessions = await InteractionModel.getSessions(
        { limit: 100, offset: 0 },
        admin.id,
        true,
        { sessionId: "delta-sessions" },
      );

      expect(sessions.data).toHaveLength(1);
      expect(sessions.data[0].lastUserMessagePreview).toBe(headText);
      // The reconstructed tip is the most recent interaction.
      const tip = await InteractionModel.findById(tipId);
      expect(messagesOf(tip?.request)).toHaveLength(expectedLength);
    });
  });
});
