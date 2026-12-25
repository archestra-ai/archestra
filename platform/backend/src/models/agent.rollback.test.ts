import {
  ARCHESTRA_MCP_CATALOG_ID,
  BUILT_IN_AGENT_IDS,
  BUILT_IN_AGENT_NAMES,
  PLAYWRIGHT_MCP_CATALOG_ID,
  TOOL_CREATE_AGENT_FULL_NAME,
  TOOL_LIST_SKILLS_FULL_NAME,
  TOOL_QUERY_KNOWLEDGE_SOURCES_FULL_NAME,
  TOOL_RUN_TOOL_FULL_NAME,
  TOOL_SEARCH_TOOLS_FULL_NAME,
  TOOL_TODO_WRITE_FULL_NAME,
} from "@archestra/shared";
import { and, eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { accessGrants, describe, expect, test } from "@/test";
import type { InteractionRequest, InteractionResponse } from "@/types";
import { drainBackgroundWork } from "@/utils/background-work";
import AgentModel from "./agent";
import AgentExcludedToolModel from "./agent-excluded-tool";
import AgentKnowledgeBaseModel from "./agent-knowledge-base";
import AgentToolModel from "./agent-tool";
import AgentUsageModel from "./agent-usage";
import McpToolCallModel from "./mcp-tool-call";
import MemberModel from "./member";
import ModelModel from "./model";
import OrganizationModel from "./organization";
import ResourcePermissionPolicyModel from "./resource-permission-policy";
import TeamModel from "./team";
import ToolModel from "./tool";

describe("AgentModel", () => {
  test("can create an agent", async ({ makeAgent }) => {
    await makeAgent({
      name: "Test Agent",
    });
    await makeAgent({
      name: "Test Agent 2",
    });

    expect(await AgentModel.findAll()).toHaveLength(2);
  });

  describe("resolved LLM metadata", () => {
    test("resolves provider + per-user flag from the agent's configured key", async ({
      makeOrganization,
      makeMember,
      makeUser,
      makeAgent,
      makeLlmProviderApiKey,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id);

      const copilotKey = await makeLlmProviderApiKey(org.id, null, {
        userId: user.id,
        name: "GitHub Copilot",
        provider: "github-copilot",
      });
      const copilotModel = await ModelModel.create({
        externalId: "github-copilot/gpt-4",
        provider: "github-copilot",
        modelId: "gpt-4",
        inputModalities: null,
        outputModalities: null,
      });
      const agent = await makeAgent({
        name: "Copilot Agent",
        organizationId: org.id,
        llmApiKeyId: copilotKey.id,
        modelId: copilotModel.id,
      });

      const fetched = await AgentModel.findById(agent.id);
      expect(fetched?.resolvedLlmProvider).toBe("github-copilot");
      expect(fetched?.resolvedLlmProviderKeyName).toBe("GitHub Copilot");
      expect(fetched?.llmProviderRequiresPerUserCredential).toBe(true);
      // The model's human name, so a viewer without key access sees "gpt-4"
      // rather than the model row's UUID.
      expect(fetched?.resolvedLlmModelName).toBe("gpt-4");

      // The same metadata must appear on list responses, not just findById.
      const listed = (await AgentModel.findAll()).find(
        (a) => a.id === agent.id,
      );
      expect(listed?.resolvedLlmProvider).toBe("github-copilot");
      expect(listed?.resolvedLlmProviderKeyName).toBe("GitHub Copilot");
      expect(listed?.llmProviderRequiresPerUserCredential).toBe(true);
    });

    test("a pinned organization GitHub App Copilot key is shared: the flag is false", async ({
      makeOrganization,
      makeAgent,
      makeLlmProviderApiKey,
    }) => {
      const org = await makeOrganization();
      const appKey = await makeLlmProviderApiKey(org.id, null, {
        name: "Enterprise Copilot",
        provider: "github-copilot",
      });
      await db
        .update(schema.llmProviderApiKeysTable)
        .set({ credentialKind: "github_app" })
        .where(eq(schema.llmProviderApiKeysTable.id, appKey.id));
      const copilotModel = await ModelModel.create({
        externalId: "github-copilot/gpt-4.1",
        provider: "github-copilot",
        modelId: "gpt-4.1",
        inputModalities: null,
        outputModalities: null,
      });
      const agent = await makeAgent({
        name: "Enterprise Copilot Agent",
        organizationId: org.id,
        llmApiKeyId: appKey.id,
        modelId: copilotModel.id,
      });

      const fetched = await AgentModel.findById(agent.id);
      expect(fetched?.resolvedLlmProvider).toBe("github-copilot");
      expect(fetched?.llmProviderRequiresPerUserCredential).toBe(false);

      const listed = (await AgentModel.findAll()).find(
        (a) => a.id === agent.id,
      );
      expect(listed?.llmProviderRequiresPerUserCredential).toBe(false);
    });

    test("falls back to the pinned model's provider with the flag false", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const anthropicModel = await ModelModel.create({
        externalId: "anthropic/claude-3-5-sonnet",
        provider: "anthropic",
        modelId: "claude-3-5-sonnet",
        inputModalities: null,
        outputModalities: null,
      });
      const agent = await makeAgent({
        name: "Anthropic Agent",
        organizationId: org.id,
        modelId: anthropicModel.id,
      });

      const fetched = await AgentModel.findById(agent.id);
      expect(fetched?.resolvedLlmProvider).toBe("anthropic");
      expect(fetched?.llmProviderRequiresPerUserCredential).toBe(false);
    });

    test("leaves provider null when no LLM is configured", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({
        name: "No LLM Agent",
        organizationId: org.id,
      });

      const fetched = await AgentModel.findById(agent.id);
      expect(fetched?.resolvedLlmProvider ?? null).toBeNull();
      expect(fetched?.llmProviderRequiresPerUserCredential ?? false).toBe(
        false,
      );
    });
  });

  test("lists that skip the total still know whether another page follows", async ({
    makeAdmin,
    makeAgent,
    makeOrganization,
    makeMember,
  }) => {
    const organization = await makeOrganization();
    const user = await makeAdmin();
    await makeMember(user.id, organization.id, { role: "admin" });
    for (const name of ["a", "b", "c", "d", "e"]) {
      await makeAgent({
        name,
        organizationId: organization.id,
        authorId: user.id,
      });
    }
    const page = (offset: number, includeTotal: boolean) =>
      AgentModel.findAllPaginated(
        { limit: 2, offset },
        { sortBy: "name", sortDirection: "asc" },
        { organizationId: organization.id, includeTotal },
        user.id,
        true,
      );
    const counted = await page(0, true);
    const total = counted.pagination.total;
    for (let offset = 0; offset < total + 2; offset += 2) {
      const [withTotal, withoutTotal] = await Promise.all([
        page(offset, true),
        page(offset, false),
      ]);
      expect(withoutTotal.data.map((agent) => agent.id)).toEqual(
        withTotal.data.map((agent) => agent.id),
      );
      expect(withoutTotal.pagination.hasNext).toBe(
        withTotal.pagination.hasNext,
      );
      // A lower bound: the agents up to this page, plus one when more follow.
      expect(withoutTotal.pagination.total).toBe(
        offset + Math.min(3, Math.max(0, total - offset)),
      );
    }
  });

  test("pages put the caller's personal agents first and walk the rest in sort order without gaps", async ({
    makeAdmin,
    makeAgent,
    makeOrganization,
    makeMember,
  }) => {
    const organization = await makeOrganization();
    const user = await makeAdmin();
    await makeMember(user.id, organization.id, { role: "admin" });
    const other = await makeAdmin();
    await makeMember(other.id, organization.id, { role: "admin" });
    const sameTime = new Date("2026-01-01T00:00:00Z");
    const make = async (name: string, mine: boolean, personal: boolean) => {
      const agent = await makeAgent({
        name,
        organizationId: organization.id,
        authorId: mine ? user.id : other.id,
        access: personal ? "personal" : "org",
      });
      // Bulk-created agents share a creation time; the id must break ties.
      await db
        .update(schema.agentsTable)
        .set({ createdAt: sameTime })
        .where(eq(schema.agentsTable.id, agent.id));
      return { id: agent.id, name, first: mine && personal };
    };
    const agents = [
      await make("m-mine-1", true, true),
      await make("c-mine-2", true, true),
      await make("q-mine-3", true, true),
      await make("x-mine-shared", true, false),
      await make("a-theirs", false, false),
      await make("k-theirs", false, false),
      await make("b-theirs-personal", false, true),
      await make("z-theirs", false, false),
    ];
    for (const [sortBy, direction] of [
      ["name", "asc"],
      ["name", "desc"],
      ["createdAt", "asc"],
      ["createdAt", "desc"],
    ] as const) {
      const visible = (
        await AgentModel.findAllPaginated(
          { limit: 100, offset: 0 },
          { sortBy, sortDirection: direction },
          { organizationId: organization.id },
          user.id,
          true,
        )
      ).data.map((agent) => agent.id);
      const key = (agent: (typeof agents)[number]) =>
        `${sortBy === "name" ? agent.name : sameTime.toISOString()}\0${agent.id}`;
      const expected = agents
        .filter((agent) => visible.includes(agent.id))
        .sort((a, b) => {
          if (a.first !== b.first) return a.first ? -1 : 1;
          const order = key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
          return direction === "asc" ? order : -order;
        })
        .map((agent) => agent.id);
      expect(visible).toEqual(expected);
      // Smaller pages fall wholly within the caller's own agents, straddle
      // the boundary to the rest, or lie past it, and must add up to the same
      // list.
      for (const limit of [1, 2, 3]) {
        const paged: string[] = [];
        for (let offset = 0; offset < expected.length; offset += limit) {
          const page = await AgentModel.findAllPaginated(
            { limit, offset },
            { sortBy, sortDirection: direction },
            { organizationId: organization.id },
            user.id,
            true,
          );
          expect(page.pagination.total).toBe(expected.length);
          paged.push(...page.data.map((agent) => agent.id));
        }
        expect(paged).toEqual(expected);
      }
    }
  });

  test("filters paginated agents by configured provider key", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeLlmProviderApiKey,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    // Organization-wide reach is a grant to the reader's role, so the caller
    // needs a membership to carry one.
    await makeMember(user.id, organization.id);
    const selectedKey = await makeLlmProviderApiKey(organization.id, null, {
      userId: user.id,
      name: "Selected key",
      provider: "openai",
      access: "org",
    });
    const otherKey = await makeLlmProviderApiKey(organization.id, null, {
      userId: user.id,
      name: "Other key",
      provider: "anthropic",
      access: "org",
    });
    await makeAgent({
      name: "Selected agent",
      organizationId: organization.id,
      llmApiKeyId: selectedKey.id,
    });
    await makeAgent({
      name: "Other agent",
      organizationId: organization.id,
      llmApiKeyId: otherKey.id,
    });

    const result = await AgentModel.findAllPaginated(
      { limit: 20, offset: 0 },
      undefined,
      { organizationId: organization.id, providerApiKeyId: selectedKey.id },
      user.id,
      true,
    );

    expect(result.data.map((agent) => agent.name)).toEqual(["Selected agent"]);
    expect(result.pagination.total).toBe(1);
  });

  describe("sandboxAvailable", () => {
    test("is false on findById when the sandbox feature is disabled", async ({
      makeOrganization,
      makeMember,
      makeUser,
      makeAgent,
    }) => {
      // The sandbox feature is off in the test environment, so the per-agent
      // availability check short-circuits to false for any user.
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id);
      const agent = await makeAgent({
        name: "Sandbox Agent",
        organizationId: org.id,
      });

      const fetched = await AgentModel.findById(agent.id, user.id, true);
      expect(fetched?.sandboxAvailable).toBe(false);
    });

    test("is left absent when no requesting user is given (fail-closed)", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({
        name: "Userless Lookup Agent",
        organizationId: org.id,
      });

      const fetched = await AgentModel.findById(agent.id);
      expect(fetched?.sandboxAvailable).toBeUndefined();
    });
  });

  describe("findBasicByOrganizationIdAndIds", () => {
    test("returns only agents from the requested organization", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const organization = await makeOrganization();
      const otherOrganization = await makeOrganization();

      const includedAgent = await makeAgent({
        name: "Included Agent",
        organizationId: organization.id,
      });
      const excludedAgent = await makeAgent({
        name: "Excluded Agent",
        organizationId: otherOrganization.id,
      });

      const result = await AgentModel.findBasicByOrganizationIdAndIds({
        organizationId: organization.id,
        agentIds: [includedAgent.id, excludedAgent.id],
      });

      expect(result).toEqual([
        {
          id: includedAgent.id,
          name: "Included Agent",
          agentType: includedAgent.agentType,
          environmentId: includedAgent.environmentId,
        },
      ]);
    });

    test("returns basic agent fields ordered by newest first", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const organization = await makeOrganization();

      const olderAgent = await makeAgent({
        name: "Older Agent",
        organizationId: organization.id,
      });
      const newerAgent = await makeAgent({
        name: "Newer Agent",
        organizationId: organization.id,
      });
      // Back-to-back creates can land on the same createdAt millisecond,
      // making "newest first" a coin flip. Backdate the older agent so the
      // assertion pins ordering intent, not scheduler timing.
      await db
        .update(schema.agentsTable)
        .set({ createdAt: new Date(Date.now() - 60_000) })
        .where(eq(schema.agentsTable.id, olderAgent.id));

      const result = await AgentModel.findBasicByOrganizationIdAndIds({
        organizationId: organization.id,
        agentIds: [olderAgent.id, newerAgent.id],
      });

      expect(result).toEqual([
        {
          id: newerAgent.id,
          name: "Newer Agent",
          agentType: newerAgent.agentType,
          environmentId: newerAgent.environmentId,
        },
        {
          id: olderAgent.id,
          name: "Older Agent",
          agentType: olderAgent.agentType,
          environmentId: olderAgent.environmentId,
        },
      ]);
    });
  });

  describe("exists", () => {
    test("returns true for an existing agent", async ({ makeAgent }) => {
      const agent = await makeAgent({
        name: "Test Agent",
      });

      const exists = await AgentModel.exists(agent.id);
      expect(exists).toBe(true);
    });

    test("returns false for a non-existent agent", async () => {
      const nonExistentId = "00000000-0000-0000-0000-000000000000";
      const exists = await AgentModel.exists(nonExistentId);
      expect(exists).toBe(false);
    });
  });

  describe("existsBatch", () => {
    test("returns Set of existing agent IDs", async ({ makeAgent }) => {
      const agent1 = await makeAgent({
        name: "Test Agent 1",
      });
      const agent2 = await makeAgent({
        name: "Test Agent 2",
      });
      const nonExistentId = "00000000-0000-0000-0000-000000000000";

      const existingIds = await AgentModel.existsBatch([
        agent1.id,
        agent2.id,
        nonExistentId,
      ]);

      expect(existingIds).toBeInstanceOf(Set);
      expect(existingIds.size).toBe(2);
      expect(existingIds.has(agent1.id)).toBe(true);
      expect(existingIds.has(agent2.id)).toBe(true);
      expect(existingIds.has(nonExistentId)).toBe(false);
    });

    test("returns empty Set for empty input", async () => {
      const existingIds = await AgentModel.existsBatch([]);

      expect(existingIds).toBeInstanceOf(Set);
      expect(existingIds.size).toBe(0);
    });

    test("returns empty Set when no agents exist", async () => {
      const nonExistentId1 = "00000000-0000-0000-0000-000000000000";
      const nonExistentId2 = "00000000-0000-4000-8000-000000000099";

      const existingIds = await AgentModel.existsBatch([
        nonExistentId1,
        nonExistentId2,
      ]);

      expect(existingIds).toBeInstanceOf(Set);
      expect(existingIds.size).toBe(0);
    });

    test("handles duplicate IDs in input", async ({ makeAgent }) => {
      const agent = await makeAgent({
        name: "Test Agent",
      });

      const existingIds = await AgentModel.existsBatch([
        agent.id,
        agent.id,
        agent.id,
      ]);

      expect(existingIds.size).toBe(1);
      expect(existingIds.has(agent.id)).toBe(true);
    });
  });

  describe("Access Control", () => {
    test("can create agent with team assignments", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeTeam,
      makeAgent,
    }) => {
      const user = await makeUser();
      const org = await makeOrganization();
      await makeMember(user.id, org.id);
      const team = await makeTeam(org.id, user.id);

      const agent = await makeAgent({
        organizationId: org.id,
        name: "Test Agent",
        access: { teams: [team.id] },
        legacy: { scope: "team", teams: [team.id] },
      });

      expect(agent.teams).toHaveLength(1);
      expect(agent.teams[0]).toMatchObject({ id: team.id, name: team.name });
    });

    test("admin can see all agents", async ({
      makeAdmin,
      makeAgent,
      makeOrganization,
      makeMember,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      await makeAgent({ organizationId: org.id, name: "Agent 1" });
      await makeAgent({ organizationId: org.id, name: "Agent 2" });
      await makeAgent({ organizationId: org.id, name: "Agent 3" });

      const agents = await AgentModel.findAll(admin.id, true);
      expect(agents).toHaveLength(3);
    });

    test("filtering by a team cannot bypass scoped read grants", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeTeam,
      makeAgent,
    }) => {
      const admin = await makeUser();
      const other = await makeUser();
      const org = await makeOrganization();
      await makeMember(other.id, org.id);
      await makeMember(admin.id, org.id);

      // A team the admin belongs to, and one they don't.
      const myTeam = await makeTeam(org.id, admin.id, { name: "Mine" });
      await TeamModel.addMember(myTeam.id, admin.id);
      const foreignTeam = await makeTeam(org.id, other.id, { name: "Foreign" });

      await makeAgent({
        organizationId: org.id,
        name: "Org Agent",
      });
      await makeAgent({
        organizationId: org.id,
        name: "Mine Team Agent",
        access: { teams: [myTeam.id] },
        legacy: { scope: "team", teams: [myTeam.id] },
      });
      await makeAgent({
        organizationId: org.id,
        name: "Foreign Team Agent",
        access: { teams: [foreignTeam.id] },
        legacy: { scope: "team", teams: [foreignTeam.id] },
      });

      // The unscoped "All" view shows an admin only the agents they can access:
      // the team-shared agent for a team they aren't in is dropped (oversight).
      const all = await AgentModel.findAllPaginated(
        { limit: 50, offset: 0 },
        undefined,
        { scope: undefined },
        admin.id,
        true,
      );
      expect(all.data.map((a) => a.name).sort()).toEqual([
        "Mine Team Agent",
        "Org Agent",
      ]);

      // A legacy filter never expands access beyond the actor’s grants.
      const teamView = await AgentModel.findAllPaginated(
        { limit: 50, offset: 0 },
        undefined,
        { scope: "team", teamIds: [foreignTeam.id] },
        admin.id,
        true,
      );
      expect(teamView.data).toEqual([]);
    });

    test("member only sees agents in their teams", async ({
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

      // Create two teams
      const team1 = await makeTeam(org.id, admin.id, { name: "Team 1" });
      const team2 = await makeTeam(org.id, admin.id, { name: "Team 2" });

      // Add user1 to team1, user2 to team2
      await TeamModel.addMember(team1.id, user1.id);
      await TeamModel.addMember(team2.id, user2.id);

      // Create agents assigned to different teams
      const agent1 = await makeAgent({
        organizationId: org.id,
        name: "Agent 1",
        access: { teams: [team1.id] },
      });
      await makeAgent({
        organizationId: org.id,
        name: "Agent 2",
        access: { teams: [team2.id] },
      });
      await makeAgent({
        organizationId: org.id,
        name: "Agent 3",
      });

      // user1 has access to agent1 (via team1) and agent3 (org-wide)
      const agents = await AgentModel.findAll(user1.id, false);
      expect(agents).toHaveLength(2);
      expect(agents.map((a) => a.id)).toContain(agent1.id);
    });

    test("member with no team membership sees empty list", async ({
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

      const team = await makeTeam(org.id, admin.id);
      await TeamModel.addMember(team.id, user1.id);

      await makeAgent({
        organizationId: org.id,
        name: "Agent 1",
        access: { teams: [team.id] },
      });

      // user2 is not in any team
      const agents = await AgentModel.findAll(user2.id, false);
      expect(agents).toHaveLength(0);
    });

    test("findById returns agent for admin", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();

      const agent = await makeAgent({
        name: "Test Agent",
      });

      const foundAgent = await AgentModel.findById(agent.id, admin.id, true);
      expect(foundAgent).not.toBeNull();
      expect(foundAgent?.id).toBe(agent.id);
    });

    test("findById returns agent for user in assigned team", async ({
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

      const agent = await makeAgent({
        organizationId: org.id,
        name: "Test Agent",
        access: { teams: [team.id] },
      });

      const foundAgent = await AgentModel.findById(agent.id, user.id, false);
      expect(foundAgent).not.toBeNull();
      expect(foundAgent?.id).toBe(agent.id);
    });

    test("findById returns null for user not in assigned teams", async ({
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

      const team = await makeTeam(org.id, admin.id);
      await TeamModel.addMember(team.id, user1.id);

      const agent = await makeAgent({
        organizationId: org.id,
        name: "Test Agent",
        access: { teams: [team.id] },
      });

      const foundAgent = await AgentModel.findById(agent.id, user2.id, false);
      expect(foundAgent).toBeNull();
    });

    test("findLlmSelectionFieldsById returns selection fields for an admin", async ({
      makeAdmin,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const agent = await makeAgent({
        name: "Test Agent",
      });

      const fields = await AgentModel.findLlmSelectionFieldsById(
        agent.id,
        admin.id,
        true,
      );
      expect(fields).not.toBeNull();
      expect(fields).toEqual({
        llmApiKeyId: null,
        modelId: null,
        modelPoolId: null,
        autoRouterId: null,
        runtime: null,
      });
    });

    test("findLlmSelectionFieldsById returns selection fields for a user in an assigned team", async ({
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

      const agent = await makeAgent({
        organizationId: org.id,
        name: "Test Agent",
        access: { teams: [team.id] },
      });

      const fields = await AgentModel.findLlmSelectionFieldsById(
        agent.id,
        user.id,
        false,
      );
      expect(fields).not.toBeNull();
      expect(fields).toHaveProperty("llmApiKeyId");
      expect(fields).toHaveProperty("modelId");
    });

    test("findLlmSelectionFieldsById returns null for a user not in assigned teams", async ({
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

      const team = await makeTeam(org.id, admin.id);
      await TeamModel.addMember(team.id, user1.id);

      const agent = await makeAgent({
        organizationId: org.id,
        name: "Test Agent",
        access: { teams: [team.id] },
      });

      // The access gate must hold for the narrow fetch exactly as for findById.
      const fields = await AgentModel.findLlmSelectionFieldsById(
        agent.id,
        user2.id,
        false,
      );
      expect(fields).toBeNull();
    });

    // An agent's `teams` are the teams its grants reach. Writing the retired
    // team rows on update no longer changes who the agent is shared with, so
    // the response keeps showing the granted team.
    test("an agent's teams follow its grants, not the retired team rows", async ({
      makeAdmin,
      makeOrganization,
      makeMember,
      makeTeam,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      const team1 = await makeTeam(org.id, admin.id, { name: "Team 1" });
      const team2 = await makeTeam(org.id, admin.id, { name: "Team 2" });

      const agent = await makeAgent({
        organizationId: org.id,
        name: "Test Agent",
        access: { teams: [team1.id] },
      });

      expect(agent.teams).toHaveLength(1);
      expect(agent.teams[0]).toMatchObject({ id: team1.id, name: team1.name });
      // `scope` is read from the grants too, not the stored "personal".
      expect(agent.scope).toBe("team");
      expect((await AgentModel.findById(agent.id))?.scope).toBe("team");

      const updatedAgent = await AgentModel.update(agent.id, {
        teams: [team2.id],
      });

      expect(updatedAgent?.teams).toEqual([
        expect.objectContaining({ id: team1.id, name: team1.name }),
      ]);
    });

    test("update without teams keeps existing assignments", async ({
      makeAdmin,
      makeOrganization,
      makeMember,
      makeTeam,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      const team = await makeTeam(org.id, admin.id);

      const agent = await makeAgent({
        organizationId: org.id,
        name: "Test Agent",
        access: { teams: [team.id] },
        legacy: { scope: "team", teams: [team.id] },
      });

      const initialTeams = agent.teams;

      // Update only the name
      const updatedAgent = await AgentModel.update(agent.id, {
        name: "Updated Name",
      });

      expect(updatedAgent?.name).toBe("Updated Name");
      expect(updatedAgent?.teams).toEqual(initialTeams);
    });

    test("teams is always populated in responses", async ({
      makeAdmin,
      makeOrganization,
      makeMember,
      makeTeam,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      const team = await makeTeam(org.id, admin.id);

      const agent = await makeAgent({
        organizationId: org.id,
        name: "Test Agent",
        access: { teams: [team.id] },
        legacy: { scope: "team", teams: [team.id] },
      });

      expect(agent.teams).toBeDefined();
      expect(Array.isArray(agent.teams)).toBe(true);
      expect(agent.teams).toHaveLength(1);

      const foundAgent = await AgentModel.findById(agent.id);
      expect(foundAgent?.teams).toBeDefined();
      expect(Array.isArray(foundAgent?.teams)).toBe(true);
    });
  });

  describe("Team Assignment Validation", () => {
    test("admin can create agent without any team", async ({ makeAgent }) => {
      const agent = await makeAgent({
        name: "No Team Agent",
      });

      expect(agent.teams).toHaveLength(0);

      // Verify agent is accessible (admins can see all agents)
      const foundAgent = await AgentModel.findById(agent.id);
      expect(foundAgent).not.toBeNull();
    });

    test("admin can create agent with any team regardless of membership", async ({
      makeAdmin,
      makeOrganization,
      makeMember,
      makeTeam,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      // Create a team where admin is NOT a member
      const team = await makeTeam(org.id, admin.id, {
        name: "Team Admin Not In",
      });
      // Note: makeTeam creates team but doesn't automatically add the creator as member

      const agent = await makeAgent({
        organizationId: org.id,
        name: "Admin Created Agent",
        access: { teams: [team.id] },
        legacy: { scope: "team", teams: [team.id] },
      });

      expect(agent.teams).toHaveLength(1);
      expect(agent.teams[0].id).toBe(team.id);
    });

    test("non-admin user can only see agents in teams they belong to", async ({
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

      const userTeam = await makeTeam(org.id, admin.id, { name: "User Team" });
      const otherTeam = await makeTeam(org.id, admin.id, {
        name: "Other Team",
      });

      // Add user to userTeam only
      await TeamModel.addMember(userTeam.id, user.id);

      // Create agents in different teams
      const userTeamAgent = await makeAgent({
        organizationId: org.id,
        name: "User Team Agent",
        access: { teams: [userTeam.id] },
      });
      await makeAgent({
        organizationId: org.id,
        name: "Other Team Agent",
        access: { teams: [otherTeam.id] },
      });
      await makeAgent({
        organizationId: org.id,
        name: "No Team Agent",
      });

      // Non-admin user sees agent in their team + org-wide agents
      const agents = await AgentModel.findAll(user.id, false);
      expect(agents).toHaveLength(2);
      expect(agents.map((a) => a.id)).toContain(userTeamAgent.id);
    });

    test("non-admin user can see org-wide agents (no team)", async ({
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

      const userTeam = await makeTeam(org.id, admin.id);
      await TeamModel.addMember(userTeam.id, user.id);

      // Create agent with no teams (org-wide)
      const orgWideAgent = await makeAgent({
        organizationId: org.id,
        name: "No Team Agent",
      });

      // Non-admin user should see org-wide agents
      const agents = await AgentModel.findAll(user.id, false);
      expect(agents.map((a) => a.id)).toContain(orgWideAgent.id);
    });

    test("user with no team membership sees empty list", async ({
      makeUser,
      makeAdmin,
      makeOrganization,
      makeMember,
      makeTeam,
      makeAgent,
    }) => {
      const userWithNoTeam = await makeUser();
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });
      await makeMember(userWithNoTeam.id, org.id);

      const team = await makeTeam(org.id, admin.id);

      // Create agents with and without teams
      await makeAgent({
        organizationId: org.id,
        name: "Agent in Team",
        access: { teams: [team.id] },
      });
      await makeAgent({
        organizationId: org.id,
        name: "Agent without Team",
      });

      // User with no team membership should still see org-wide agents
      const agents = await AgentModel.findAll(userWithNoTeam.id, false);
      expect(agents).toHaveLength(1);
      expect(agents[0].name).toBe("Agent without Team");
    });

    test("getUserTeamIds returns correct teams for validation", async ({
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

      const team1 = await makeTeam(org.id, admin.id, { name: "Team 1" });
      const team2 = await makeTeam(org.id, admin.id, { name: "Team 2" });
      const team3 = await makeTeam(org.id, admin.id, { name: "Team 3" });

      // Add user to team1 and team2 only
      await TeamModel.addMember(team1.id, user.id);
      await TeamModel.addMember(team2.id, user.id);

      const userTeamIds = await TeamModel.getUserTeamIds(user.id);

      // User should be in exactly 2 teams
      expect(userTeamIds).toHaveLength(2);
      expect(userTeamIds).toContain(team1.id);
      expect(userTeamIds).toContain(team2.id);
      expect(userTeamIds).not.toContain(team3.id);

      // Creating an agent with team1 should work (user is member)
      const agent = await makeAgent({
        organizationId: org.id,
        name: "Valid Agent",
        access: { teams: [team1.id] },
        legacy: { scope: "team", teams: [team1.id] },
      });
      expect(agent.teams).toHaveLength(1);
      expect(agent.teams[0].id).toBe(team1.id);
    });
  });

  describe("Label Ordering", () => {
    test("labels are returned in alphabetical order by key", async ({
      makeAgent,
    }) => {
      // Create an agent with labels in non-alphabetical order
      const agent = await makeAgent({
        name: "Test Agent",
        labels: [
          { key: "region", value: "us-west-2" },
          { key: "environment", value: "production" },
          { key: "team", value: "engineering" },
        ],
      });

      // Verify labels are returned in alphabetical order
      expect(agent.labels).toHaveLength(3);
      expect(agent.labels[0].key).toBe("environment");
      expect(agent.labels[0].value).toBe("production");
      expect(agent.labels[1].key).toBe("region");
      expect(agent.labels[1].value).toBe("us-west-2");
      expect(agent.labels[2].key).toBe("team");
      expect(agent.labels[2].value).toBe("engineering");
    });

    test("findById returns labels in alphabetical order", async ({
      makeAgent,
    }) => {
      // Create an agent with labels
      const agent = await makeAgent({
        name: "Test Agent",
        labels: [
          { key: "zebra", value: "last" },
          { key: "alpha", value: "first" },
          { key: "beta", value: "second" },
        ],
      });

      // Retrieve the agent by ID
      const foundAgent = await AgentModel.findById(agent.id);

      if (!foundAgent) {
        throw new Error("Agent not found");
      }

      expect(foundAgent.labels).toHaveLength(3);
      expect(foundAgent.labels[0].key).toBe("alpha");
      expect(foundAgent.labels[1].key).toBe("beta");
      expect(foundAgent.labels[2].key).toBe("zebra");
    });

    test("findAll returns labels in alphabetical order for all agents", async ({
      makeAgent,
    }) => {
      // Create multiple agents with labels
      await makeAgent({
        name: "Agent 1",
        labels: [
          { key: "environment", value: "prod" },
          { key: "application", value: "web" },
        ],
      });

      await makeAgent({
        name: "Agent 2",
        labels: [
          { key: "zone", value: "us-east" },
          { key: "deployment", value: "blue" },
        ],
      });

      const agents = await AgentModel.findAll();

      expect(agents).toHaveLength(2);

      // Check first agent's labels are sorted
      const agent1 = agents.find((a) => a.name === "Agent 1");
      if (!agent1) {
        throw new Error("Agent 1 not found");
      }

      expect(agent1.labels[0].key).toBe("application");
      expect(agent1.labels[1].key).toBe("environment");

      // Check second agent's labels are sorted
      const agent2 = agents.find((a) => a.name === "Agent 2");
      if (!agent2) {
        throw new Error("Agent 2 not found");
      }

      expect(agent2.labels[0].key).toBe("deployment");
      expect(agent2.labels[1].key).toBe("zone");
    });
  });

  describe("Pagination", () => {
    test("pagination count matches filtered results for non-admin user", async ({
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

      // Create team and add user to it
      const team = await makeTeam(org.id, admin.id, { name: "Team 1" });
      await TeamModel.addMember(team.id, user.id);

      // Create 4 agents: 1 with team assignment, 3 org-scoped
      await makeAgent({
        organizationId: org.id,
        name: "Agent 1",
        access: { teams: [team.id] },
      });
      await makeAgent({
        organizationId: org.id,
        name: "Agent 2",
      });
      await makeAgent({
        organizationId: org.id,
        name: "Agent 3",
      });
      await makeAgent({
        organizationId: org.id,
        name: "Agent 4",
      });

      // Query as non-admin user (should only see Agent 1)
      const result = await AgentModel.findAllPaginated(
        { limit: 20, offset: 0 },
        { sortBy: "createdAt", sortDirection: "desc" },
        {},
        user.id,
        false, // not admin
      );

      // User sees Agent 1 (via team) + 3 org-wide agents
      expect(result.data).toHaveLength(4);
      expect(result.pagination.total).toBe(4);
      expect(result.data.map((a) => a.name)).toContain("Agent 1");
    });

    test("pagination count includes all agents for admin", async ({
      makeAdmin,
      makeAgent,
      makeOrganization,
      makeMember,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      // Create 3 agents
      await makeAgent({ organizationId: org.id, name: "Agent 1" });
      await makeAgent({ organizationId: org.id, name: "Agent 2" });
      await makeAgent({ organizationId: org.id, name: "Agent 3" });

      // Query as admin (should see all agents)
      const result = await AgentModel.findAllPaginated(
        { limit: 20, offset: 0 },
        { sortBy: "createdAt", sortDirection: "desc" },
        {},
        admin.id,
        true, // is admin
      );

      expect(result.data.length).toBe(result.pagination.total);
      expect(result.pagination.total).toBe(3);
    });

    test("pagination works correctly when agents have many tools", async ({
      makeAdmin,
      makeTool,
      makeAgentTool,
      makeAgent,
      makeOrganization,
      makeMember,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      // Create 5 agents with varying numbers of tools
      const agent1 = await makeAgent({
        organizationId: org.id,
        name: "Agent 1",
      });
      const agent2 = await makeAgent({
        organizationId: org.id,
        name: "Agent 2",
      });
      const agent3 = await makeAgent({
        organizationId: org.id,
        name: "Agent 3",
      });
      await makeAgent({ organizationId: org.id, name: "Agent 4" });
      await makeAgent({ organizationId: org.id, name: "Agent 5" });

      // Give agent1 and agent2 many tools (50+ each) via junction table
      for (let i = 0; i < 50; i++) {
        const tool = await makeTool({
          name: `tool_agent1_${i}`,
          description: `Tool ${i} for agent 1`,
          parameters: {},
        });
        await makeAgentTool(agent1.id, tool.id);
      }

      for (let i = 0; i < 50; i++) {
        const tool = await makeTool({
          name: `tool_agent2_${i}`,
          description: `Tool ${i} for agent 2`,
          parameters: {},
        });
        await makeAgentTool(agent2.id, tool.id);
      }

      // Give agent3 a few tools via junction table
      for (let i = 0; i < 5; i++) {
        const tool = await makeTool({
          name: `tool_agent3_${i}`,
          description: `Tool ${i} for agent 3`,
          parameters: {},
        });
        await makeAgentTool(agent3.id, tool.id);
      }

      // agent4 and agent5 have no tools (just the default archestra tools)

      // Query with limit=20 - this should return all 5 agents
      // Bug scenario: if LIMIT was applied to joined rows, we'd only get 2 agents
      const result = await AgentModel.findAllPaginated(
        { limit: 20, offset: 0 },
        { sortBy: "createdAt", sortDirection: "desc" },
        {},
        admin.id,
        true,
      );

      expect(result.data).toHaveLength(5);
      expect(result.pagination.total).toBe(5);

      // Verify all agents are returned (not just the first 2 with many tools)
      const agentNames = result.data.map((a) => a.name).sort();
      expect(agentNames).toContain("Agent 1");
      expect(agentNames).toContain("Agent 2");
      expect(agentNames).toContain("Agent 3");
      expect(agentNames).toContain("Agent 4");
      expect(agentNames).toContain("Agent 5");
    });

    test("pagination limit applies to agents, not tool rows", async ({
      makeAdmin,
      makeTool,
      makeAgentTool,
      makeAgent,
      makeOrganization,
      makeMember,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      // Create 3 agents
      const agent1 = await makeAgent({
        organizationId: org.id,
        name: "Agent A",
      });
      await makeAgent({ organizationId: org.id, name: "Agent B" });
      await makeAgent({ organizationId: org.id, name: "Agent C" });

      // Give agent1 many tools via junction table
      for (let i = 0; i < 30; i++) {
        const tool = await makeTool({
          name: `tool_${i}`,
          description: `Tool ${i}`,
          parameters: {},
        });
        await makeAgentTool(agent1.id, tool.id);
      }

      // Query with limit=2 - should return exactly 2 agents
      const result = await AgentModel.findAllPaginated(
        { limit: 2, offset: 0 },
        { sortBy: "name", sortDirection: "asc" },
        {},
        admin.id,
        true,
      );

      expect(result.data).toHaveLength(2);
      expect(result.data[0].name).toBe("Agent A");
      expect(result.data[1].name).toBe("Agent B");

      // Verify each agent has all their regular tools loaded (excluding Archestra tools)
      expect(result.data[0].tools.length).toBe(30); // Only the 30 regular tools, Archestra tools excluded
    });

    test("includeTools false keeps the page and leaves the tools out", async ({
      makeAdmin,
      makeTool,
      makeAgentTool,
      makeAgent,
      makeOrganization,
      makeMember,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });
      const withTools = await makeAgent({
        organizationId: org.id,
        name: "Agent A",
      });
      await makeAgent({ organizationId: org.id, name: "Agent B" });
      const tool = await makeTool({ name: "lookup", parameters: {} });
      await makeAgentTool(withTools.id, tool.id);
      const page = (includeTools?: boolean) =>
        AgentModel.findAllPaginated(
          { limit: 20, offset: 0 },
          { sortBy: "name", sortDirection: "asc" },
          { includeTools },
          admin.id,
          true,
        );

      const full = await page();
      const names = await page(false);

      expect(names.data.map((agent) => agent.id)).toEqual(
        full.data.map((agent) => agent.id),
      );
      expect(names.pagination.total).toBe(full.pagination.total);
      expect(full.data[0].tools).toContainEqual(
        expect.objectContaining({ id: tool.id, name: "lookup" }),
      );
      expect(names.data.every((agent) => agent.tools.length === 0)).toBe(true);
    });

    test("sorts by Tools as the column counts them, leaving out subagents and an unavailable knowledge tool", async ({
      makeAdmin,
      makeAgent,
      makeAgentTool,
      makeKnowledgeBase,
      makeMember,
      makeOrganization,
      makeTool,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });
      const subagents = await Promise.all(
        [1, 2, 3, 4].map((n) =>
          makeAgent({
            organizationId: org.id,
            name: `Sorted subagent ${n}`,
            agentType: "agent",
          }),
        ),
      );
      const gateway = (name: string) =>
        makeAgent({ organizationId: org.id, name, agentType: "mcp_gateway" });
      // Raw assignments / shown Tools: delegating 6 / 2, without sources
      // 4 / 3, with sources 4 / 4, plain 5 / 5.
      const delegating = await gateway("Sorted delegating");
      const withoutSources = await gateway("Sorted without sources");
      const withSources = await gateway("Sorted with sources");
      const plain = await gateway("Sorted plain");
      // Made after the agents: the knowledge search tool is a creation
      // default, which an agent made later would already carry.
      const knowledgeTool = await makeTool({
        name: TOOL_QUERY_KNOWLEDGE_SOURCES_FULL_NAME,
        parameters: {},
      });
      const assign = async (agentId: string, toolCount: number) => {
        for (let i = 0; i < toolCount; i++) {
          await makeAgentTool(agentId, (await makeTool()).id);
        }
      };
      await assign(delegating.id, 2);
      for (const target of subagents) {
        await AgentToolModel.assignDelegation({
          agentId: delegating.id,
          targetAgentId: target.id,
        });
      }
      for (const agent of [withoutSources, withSources]) {
        await assign(agent.id, 3);
        await makeAgentTool(agent.id, knowledgeTool.id);
      }
      await AgentKnowledgeBaseModel.assign(
        withSources.id,
        (await makeKnowledgeBase(org.id)).id,
      );
      await assign(plain.id, 5);
      const sorted = async (sortDirection: "asc" | "desc") =>
        (
          await AgentModel.findAllPaginated(
            { limit: 20, offset: 0 },
            { sortBy: "toolsCount", sortDirection },
            {
              name: "Sorted ",
              agentTypes: ["mcp_gateway"],
              includeTools: false,
            },
            admin.id,
            true,
          )
        ).data.map(({ name, toolsCount }) => [name, toolsCount]);

      const descending = [
        ["Sorted plain", 5],
        ["Sorted with sources", 4],
        ["Sorted without sources", 3],
        ["Sorted delegating", 2],
      ];
      expect(await sorted("desc")).toEqual(descending);
      expect(await sorted("asc")).toEqual([...descending].reverse());
    });

    test("applies the knowledge search tool name rule the same whether or not the list carries the tools", async ({
      makeAdmin,
      makeAgent,
      makeAgentTool,
      makeKnowledgeBase,
      makeMember,
      makeOrganization,
      makeTool,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });
      // Tool names on both sides of the knowledge search tool rule. Counted as
      // that tool: the bare name, a server prefix, a longer separator run. Not
      // counted: an empty prefix, a further segment, a longer short name.
      const server = `srv${crypto.randomUUID().slice(0, 8)}`;
      const names = [
        "query_knowledge_sources",
        `${server}__query_knowledge_sources`,
        `${server}___query_knowledge_sources`,
        "__query_knowledge_sources",
        `${server}__query_knowledge_sources__other`,
        `${server}__query_knowledge_sourcesx`,
      ];
      const tools = await Promise.all(names.map((name) => makeTool({ name })));
      const target = await makeAgent({ organizationId: org.id });
      const withSources = await makeAgent({
        organizationId: org.id,
        name: "Counted twice with sources",
      });
      const withoutSources = await makeAgent({
        organizationId: org.id,
        name: "Counted twice without sources",
      });
      for (const agent of [withSources, withoutSources]) {
        for (const tool of tools) {
          await makeAgentTool(agent.id, tool.id);
        }
        await AgentToolModel.assignDelegation({
          agentId: agent.id,
          targetAgentId: target.id,
        });
      }
      await AgentKnowledgeBaseModel.assign(
        withSources.id,
        (await makeKnowledgeBase(org.id)).id,
      );
      const counts = async (includeTools: boolean) =>
        (
          await AgentModel.findAllPaginated(
            { limit: 20, offset: 0 },
            { sortBy: "name", sortDirection: "asc" },
            { name: "Counted twice", includeTools },
            admin.id,
            true,
          )
        ).data.map(({ name, toolsCount, subagentsCount }) => ({
          name,
          toolsCount,
          subagentsCount,
        }));

      const fromSql = await counts(false);
      expect(fromSql).toEqual([
        {
          name: "Counted twice with sources",
          toolsCount: 6,
          subagentsCount: 1,
        },
        {
          name: "Counted twice without sources",
          toolsCount: 3,
          subagentsCount: 1,
        },
      ]);
      expect(await counts(true)).toEqual(fromSql);
    });

    test("counts tools and subagents as the tools show them, with or without the tools", async ({
      makeAdmin,
      makeAgent,
      makeAgentTool,
      makeKnowledgeBase,
      makeMember,
      makeOrganization,
      makeTool,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });
      const subagent = await makeAgent({
        organizationId: org.id,
        name: "Counted subagent",
        agentType: "agent",
      });
      // Same tools and subagent on both; only one has knowledge sources.
      const [withoutSources, withSources] = await Promise.all(
        ["Counted A", "Counted B"].map((name) =>
          makeAgent({ organizationId: org.id, name, agentType: "mcp_gateway" }),
        ),
      );
      // Made after the agents: the knowledge search tool is a creation
      // default, which an agent made later would already carry.
      const knowledgeTool = await makeTool({
        name: TOOL_QUERY_KNOWLEDGE_SOURCES_FULL_NAME,
        parameters: {},
      });
      const tools = [await makeTool(), await makeTool()];
      for (const agent of [withoutSources, withSources]) {
        for (const tool of [...tools, knowledgeTool]) {
          await makeAgentTool(agent.id, tool.id);
        }
        await AgentToolModel.assignDelegation({
          agentId: agent.id,
          targetAgentId: subagent.id,
        });
      }
      const knowledgeBase = await makeKnowledgeBase(org.id);
      await AgentKnowledgeBaseModel.assign(withSources.id, knowledgeBase.id);
      const page = (includeTools?: boolean) =>
        AgentModel.findAllPaginated(
          { limit: 20, offset: 0 },
          { sortBy: "name", sortDirection: "asc" },
          { name: "Counted ", agentTypes: ["mcp_gateway"], includeTools },
          admin.id,
          true,
        );

      const full = await page();
      const counted = await page(false);

      expect(
        full.data.map(({ name, toolsCount, subagentsCount }) => ({
          name,
          toolsCount,
          subagentsCount,
        })),
      ).toEqual([
        { name: "Counted A", toolsCount: 2, subagentsCount: 1 },
        { name: "Counted B", toolsCount: 3, subagentsCount: 1 },
      ]);
      for (const agent of full.data) {
        expect(agent.toolsCount).toBe(
          agent.tools.filter((tool) => !tool.delegateToAgentId).length,
        );
        expect(agent.subagentsCount).toBe(
          agent.tools.filter((tool) => tool.delegateToAgentId).length,
        );
      }
      expect(
        counted.data.map(({ toolsCount, subagentsCount, tools }) => ({
          toolsCount,
          subagentsCount,
          tools,
        })),
      ).toEqual([
        { toolsCount: 2, subagentsCount: 1, tools: [] },
        { toolsCount: 3, subagentsCount: 1, tools: [] },
      ]);
    });

    test("pagination with different sort options returns correct agent count", async ({
      makeAdmin,
      makeOrganization,
      makeMember,
      makeTeam,
      makeTool,
      makeAgentTool,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      const team1 = await makeTeam(org.id, admin.id, { name: "Team A" });
      const team2 = await makeTeam(org.id, admin.id, { name: "Team B" });
      // This test exercises sorting/pagination, not oversight: the admin's
      // unscoped "All" view only returns accessible agents, so join both teams
      // to keep every team-scoped agent below in view.
      await TeamModel.addMember(team1.id, admin.id);
      await TeamModel.addMember(team2.id, admin.id);

      // Create 4 agents with varying tools and teams
      const agent1 = await makeAgent({
        organizationId: org.id,
        name: "Zebra",
        access: { teams: [team1.id] },
      });
      const agent2 = await makeAgent({
        organizationId: org.id,
        name: "Alpha",
        access: { teams: [team2.id] },
      });
      await makeAgent({
        organizationId: org.id,
        name: "Beta",
        access: { teams: [team1.id] },
      });
      await makeAgent({
        organizationId: org.id,
        name: "Gamma",
      });

      // Give different numbers of tools via junction table
      for (let i = 0; i < 20; i++) {
        const tool = await makeTool({
          name: `tool_zebra_${i}`,
          description: `Tool ${i}`,
          parameters: {},
        });
        await makeAgentTool(agent1.id, tool.id);
      }

      for (let i = 0; i < 5; i++) {
        const tool = await makeTool({
          name: `tool_alpha_${i}`,
          description: `Tool ${i}`,
          parameters: {},
        });
        await makeAgentTool(agent2.id, tool.id);
      }

      // Test sortBy name
      const resultByName = await AgentModel.findAllPaginated(
        { limit: 10, offset: 0 },
        { sortBy: "name", sortDirection: "asc" },
        {},
        admin.id,
        true,
      );
      expect(resultByName.data).toHaveLength(4);
      expect(resultByName.data[0].name).toBe("Alpha");

      // Test sortBy createdAt
      const resultByDate = await AgentModel.findAllPaginated(
        { limit: 10, offset: 0 },
        { sortBy: "createdAt", sortDirection: "desc" },
        {},
        admin.id,
        true,
      );
      expect(resultByDate.data).toHaveLength(4);

      // Test sortBy toolsCount
      const resultByToolsCount = await AgentModel.findAllPaginated(
        { limit: 10, offset: 0 },
        { sortBy: "toolsCount", sortDirection: "desc" },
        {},
        admin.id,
        true,
      );
      expect(resultByToolsCount.data).toHaveLength(4);
      // Agent with most tools should be first
      expect(resultByToolsCount.data[0].name).toBe("Zebra");

      // Test sortBy team
      const resultByTeam = await AgentModel.findAllPaginated(
        { limit: 10, offset: 0 },
        { sortBy: "team", sortDirection: "asc" },
        {},
        admin.id,
        true,
      );
      expect(resultByTeam.data).toHaveLength(4);
    });

    test("stamps lastUsedAt from McpToolCallModel.create and sorts by it", async ({
      makeAdmin,
      makeAgent,
      makeOrganization,
      makeMember,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      const gatewayA = await makeAgent({
        organizationId: org.id,
        name: "Gateway A",
      });
      const gatewayB = await makeAgent({
        organizationId: org.id,
        name: "Gateway B",
      });
      await makeAgent({ organizationId: org.id, name: "Gateway Never Used" });

      const older = new Date("2026-07-01T10:00:00Z");
      const newer = new Date("2026-07-05T10:00:00Z");
      const newest = new Date("2026-07-06T10:00:00Z");

      // Gateway A has two calls; lastUsedAt must be the most recent one, and
      // any logged method (not just tools/call) counts as usage.
      await McpToolCallModel.create({
        agentId: gatewayA.id,
        mcpServerName: "test-server",
        method: "tools/call",
        toolCall: null,
        toolResult: null,
        createdAt: older,
      });
      await McpToolCallModel.create({
        agentId: gatewayA.id,
        mcpServerName: "test-server",
        method: "tools/list",
        toolCall: null,
        toolResult: null,
        createdAt: newest,
      });
      await McpToolCallModel.create({
        agentId: gatewayB.id,
        mcpServerName: "test-server",
        method: "tools/call",
        toolCall: null,
        toolResult: null,
        createdAt: newer,
      });
      // The stamp runs as background work after each insert.
      await drainBackgroundWork();

      const result = await AgentModel.findAllPaginated(
        { limit: 10, offset: 0 },
        undefined,
        {},
        admin.id,
        true,
      );
      const byName = new Map(result.data.map((a) => [a.name, a]));
      expect(byName.get("Gateway A")?.lastUsedAt).toEqual(newest);
      expect(byName.get("Gateway B")?.lastUsedAt).toEqual(newer);
      expect(byName.get("Gateway Never Used")?.lastUsedAt).toBeNull();

      const sortedDesc = await AgentModel.findAllPaginated(
        { limit: 10, offset: 0 },
        { sortBy: "lastUsedAt", sortDirection: "desc" },
        {},
        admin.id,
        true,
      );
      expect(sortedDesc.data.map((a) => a.name)).toEqual([
        "Gateway A",
        "Gateway B",
        "Gateway Never Used",
      ]);

      const sortedAsc = await AgentModel.findAllPaginated(
        { limit: 10, offset: 0 },
        { sortBy: "lastUsedAt", sortDirection: "asc" },
        {},
        admin.id,
        true,
      );
      expect(sortedAsc.data.map((a) => a.name)).toEqual([
        "Gateway Never Used",
        "Gateway B",
        "Gateway A",
      ]);
    });

    test("sortBy knowledgeSourcesCount orders by combined knowledge base and connector count", async ({
      makeAdmin,
      makeOrganization,
      makeMember,
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeAgent,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      // Create 3 agents with varying knowledge sources
      await makeAgent({
        organizationId: org.id,
        name: "No Sources",
      });
      const agentSome = await makeAgent({
        organizationId: org.id,
        name: "Some Sources",
      });
      const agentMany = await makeAgent({
        organizationId: org.id,
        name: "Many Sources",
      });

      // agentSome: 1 knowledge base + 1 connector = 2 sources
      const kb1 = await makeKnowledgeBase(org.id);
      const connector1 = await makeKnowledgeBaseConnector(kb1.id, org.id);
      await db.insert(schema.agentKnowledgeBasesTable).values({
        agentId: agentSome.id,
        knowledgeBaseId: kb1.id,
      });
      await db.insert(schema.agentConnectorAssignmentsTable).values({
        agentId: agentSome.id,
        connectorId: connector1.id,
      });

      // agentMany: 2 knowledge bases + 2 connectors = 4 sources
      const kb2 = await makeKnowledgeBase(org.id);
      const kb3 = await makeKnowledgeBase(org.id);
      const connector2 = await makeKnowledgeBaseConnector(kb2.id, org.id);
      const connector3 = await makeKnowledgeBaseConnector(kb3.id, org.id);
      await db.insert(schema.agentKnowledgeBasesTable).values([
        { agentId: agentMany.id, knowledgeBaseId: kb2.id },
        { agentId: agentMany.id, knowledgeBaseId: kb3.id },
      ]);
      await db.insert(schema.agentConnectorAssignmentsTable).values([
        { agentId: agentMany.id, connectorId: connector2.id },
        { agentId: agentMany.id, connectorId: connector3.id },
      ]);

      // Sort descending - Many Sources (4) > Some Sources (2) > No Sources (0)
      const resultDesc = await AgentModel.findAllPaginated(
        { limit: 10, offset: 0 },
        { sortBy: "knowledgeSourcesCount", sortDirection: "desc" },
        {},
        admin.id,
        true,
      );
      expect(resultDesc.data).toHaveLength(3);
      expect(resultDesc.data[0].name).toBe("Many Sources");
      expect(resultDesc.data[1].name).toBe("Some Sources");
      expect(resultDesc.data[2].name).toBe("No Sources");

      // Sort ascending - No Sources (0) > Some Sources (2) > Many Sources (4)
      const resultAsc = await AgentModel.findAllPaginated(
        { limit: 10, offset: 0 },
        { sortBy: "knowledgeSourcesCount", sortDirection: "asc" },
        {},
        admin.id,
        true,
      );
      expect(resultAsc.data).toHaveLength(3);
      expect(resultAsc.data[0].name).toBe("No Sources");
      expect(resultAsc.data[1].name).toBe("Some Sources");
      expect(resultAsc.data[2].name).toBe("Many Sources");
    });

    test("pagination offset works correctly with many tools", async ({
      makeAdmin,
      makeTool,
      makeAgentTool,
      makeAgent,
      makeOrganization,
      makeMember,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      // Create 5 agents, each with many tools
      const agentIds: string[] = [];
      for (let i = 1; i <= 5; i++) {
        const agent = await makeAgent({
          organizationId: org.id,
          name: `Agent ${i}`,
        });
        agentIds.push(agent.id);

        // Give each agent 20 tools via junction table
        for (let j = 0; j < 20; j++) {
          const tool = await makeTool({
            name: `tool_${i}_${j}`,
            description: `Tool ${j}`,
            parameters: {},
          });
          await makeAgentTool(agent.id, tool.id);
        }
      }

      // First page (limit=2, offset=0)
      const page1 = await AgentModel.findAllPaginated(
        { limit: 2, offset: 0 },
        { sortBy: "createdAt", sortDirection: "asc" },
        {},
        admin.id,
        true,
      );

      expect(page1.data).toHaveLength(2);
      expect(page1.pagination.total).toBe(5);

      // Second page (limit=2, offset=2)
      const page2 = await AgentModel.findAllPaginated(
        { limit: 2, offset: 2 },
        { sortBy: "createdAt", sortDirection: "asc" },
        {},
        admin.id,
        true,
      );

      expect(page2.data).toHaveLength(2);
      expect(page2.pagination.total).toBe(5);

      // Verify no overlap between pages
      const page1Ids = page1.data.map((a) => a.id);
      const page2Ids = page2.data.map((a) => a.id);
      const intersection = page1Ids.filter((id) => page2Ids.includes(id));
      expect(intersection).toHaveLength(0);
    });

    test("prioritizes the current user's personal agent ahead of other sort results", async ({
      makeAdmin,
      makeAgent,
      makeOrganization,
      makeMember,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      await makeAgent({
        organizationId: org.id,
        name: "Alpha Shared Agent",
        authorId: admin.id,
      });
      await makeAgent({
        organizationId: org.id,
        name: "Zulu Personal Agent",
        authorId: admin.id,
        access: "personal",
      });

      const result = await AgentModel.findAllPaginated(
        { limit: 10, offset: 0 },
        { sortBy: "name", sortDirection: "asc" },
        {},
        admin.id,
        true,
      );

      expect(result.data).toHaveLength(2);
      expect(result.data[0].name).toBe("Zulu Personal Agent");
      expect(result.data[0].scope).toBe("personal");
    });
  });

  describe("Archestra Tools Inclusion", () => {
    test("findAllPaginated includes Archestra MCP tools in tools array", async ({
      makeAdmin,
      makeTool,
      makeAgentTool,
      makeAgent,
      makeOrganization,
      makeMember,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      // Create an agent
      const agent = await makeAgent({
        organizationId: org.id,
        name: "Test Agent",
      });

      // Add some regular tools
      for (let i = 0; i < 3; i++) {
        const tool = await makeTool({
          name: `regular_tool_${i}`,
          description: `Regular tool ${i}`,
          parameters: {},
        });
        await makeAgentTool(agent.id, tool.id);
      }

      // Add some Archestra MCP tools (these should be included)
      for (let i = 0; i < 5; i++) {
        const tool = await makeTool({
          name: `archestra__archestra_tool_${i}`,
          description: `Archestra tool ${i}`,
          parameters: {},
        });
        await makeAgentTool(agent.id, tool.id);
      }

      // Query the agent
      const result = await AgentModel.findAllPaginated(
        { limit: 10, offset: 0 },
        { sortBy: "createdAt", sortDirection: "desc" },
        {},
        admin.id,
        true,
      );

      // Find our test agent
      const testAgent = result.data.find((a) => a.name === "Test Agent");
      expect(testAgent).toBeDefined();

      // Should include all 8 tools (3 regular + 5 Archestra)
      expect(testAgent?.tools).toHaveLength(8);

      // Verify both regular and Archestra tools are present
      const toolNames = testAgent?.tools.map((t) => t.name).sort() ?? [];
      expect(toolNames).toContain("regular_tool_0");
      expect(toolNames).toContain("regular_tool_1");
      expect(toolNames).toContain("regular_tool_2");
      expect(toolNames).toContain("archestra__archestra_tool_0");
    });

    test("sorting by toolsCount includes Archestra tools in count", async ({
      makeAdmin,
      makeTool,
      makeAgentTool,
      makeAgent,
      makeOrganization,
      makeMember,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      // Create two agents
      const agent1 = await makeAgent({
        organizationId: org.id,
        name: "Agent with 5 regular tools",
      });

      const agent2 = await makeAgent({
        organizationId: org.id,
        name: "Agent with 2 regular tools",
      });

      // Give agent1 5 regular tools + 10 Archestra tools
      for (let i = 0; i < 5; i++) {
        const tool = await makeTool({
          name: `regular_tool_agent1_${i}`,
          description: `Regular tool ${i}`,
          parameters: {},
        });
        await makeAgentTool(agent1.id, tool.id);
      }

      for (let i = 0; i < 10; i++) {
        const tool = await makeTool({
          name: `archestra__tool_agent1_${i}`,
          description: `Archestra tool ${i}`,
          parameters: {},
        });
        await makeAgentTool(agent1.id, tool.id);
      }

      // Give agent2 2 regular tools + 20 Archestra tools
      for (let i = 0; i < 2; i++) {
        const tool = await makeTool({
          name: `regular_tool_agent2_${i}`,
          description: `Regular tool ${i}`,
          parameters: {},
        });
        await makeAgentTool(agent2.id, tool.id);
      }

      for (let i = 0; i < 20; i++) {
        const tool = await makeTool({
          name: `archestra__tool_agent2_${i}`,
          description: `Archestra tool ${i}`,
          parameters: {},
        });
        await makeAgentTool(agent2.id, tool.id);
      }

      // Sort by toolsCount descending - agent1 should come first (5 > 2 regular tools)
      const result = await AgentModel.findAllPaginated(
        { limit: 10, offset: 0 },
        { sortBy: "toolsCount", sortDirection: "desc" },
        {},
        admin.id,
        true,
      );

      // Find our test agents
      const testAgent1 = result.data.find(
        (a) => a.name === "Agent with 5 regular tools",
      );
      const testAgent2 = result.data.find(
        (a) => a.name === "Agent with 2 regular tools",
      );

      expect(testAgent1).toBeDefined();
      expect(testAgent2).toBeDefined();

      // Verify the tools count includes all tools (regular + Archestra)
      expect(testAgent1?.tools).toHaveLength(15); // 5 regular + 10 Archestra
      expect(testAgent2?.tools).toHaveLength(22); // 2 regular + 20 Archestra

      // Verify sorting order based on total tools count (including Archestra)
      const agent1Index = result.data.findIndex(
        (a) => a.name === "Agent with 5 regular tools",
      );
      const agent2Index = result.data.findIndex(
        (a) => a.name === "Agent with 2 regular tools",
      );

      // agent2 should come before agent1 when sorted by toolsCount desc (22 > 15)
      expect(agent2Index).toBeLessThan(agent1Index);
    });

    test("agents with only Archestra tools show all Archestra tools", async ({
      makeAdmin,
      makeTool,
      makeAgentTool,
      makeAgent,
      makeOrganization,
      makeMember,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      // Create an agent with only Archestra tools
      const agent = await makeAgent({
        organizationId: org.id,
        name: "Archestra Only Agent",
      });

      // Add only Archestra MCP tools
      for (let i = 0; i < 3; i++) {
        const tool = await makeTool({
          name: `archestra__only_archestra_${i}`,
          description: `Archestra tool ${i}`,
          parameters: {},
        });
        await makeAgentTool(agent.id, tool.id);
      }

      // Query the agent
      const result = await AgentModel.findAllPaginated(
        { limit: 10, offset: 0 },
        { sortBy: "createdAt", sortDirection: "desc" },
        {},
        admin.id,
        true,
      );

      // Find our test agent
      const testAgent = result.data.find(
        (a) => a.name === "Archestra Only Agent",
      );
      expect(testAgent).toBeDefined();

      // Should show all 3 Archestra tools
      expect(testAgent?.tools).toHaveLength(3);
    });

    test("all tool patterns are included", async ({
      makeAdmin,
      makeTool,
      makeAgentTool,
      makeAgent,
      makeOrganization,
      makeMember,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      // Create an agent
      const agent = await makeAgent({
        organizationId: org.id,
        name: "Pattern Test Agent",
      });

      // Create tools with double underscore
      const doubleUnderscoreTool = await makeTool({
        name: "archestra__pattern_test_tool",
        description: "Archestra tool",
        parameters: {},
      });

      // Create tools with similar names
      const singleUnderscoreTool = await makeTool({
        name: "archestra_pattern_single",
        description: "Single underscore tool",
        parameters: {},
      });
      const noUnderscoreTool = await makeTool({
        name: "archestrapatterntest",
        description: "No underscore tool",
        parameters: {},
      });
      const regularTool = await makeTool({
        name: "regular_pattern_tool",
        description: "Regular tool",
        parameters: {},
      });

      await makeAgentTool(agent.id, doubleUnderscoreTool.id);
      await makeAgentTool(agent.id, singleUnderscoreTool.id);
      await makeAgentTool(agent.id, noUnderscoreTool.id);
      await makeAgentTool(agent.id, regularTool.id);

      // Query the agent
      const result = await AgentModel.findAllPaginated(
        { limit: 10, offset: 0 },
        { sortBy: "createdAt", sortDirection: "desc" },
        {},
        admin.id,
        true,
      );

      // Find our test agent
      const testAgent = result.data.find(
        (a) => a.name === "Pattern Test Agent",
      );
      expect(testAgent).toBeDefined();

      // Should have all 4 tools (no exclusion)
      expect(testAgent?.tools).toHaveLength(4);

      const toolNames = testAgent?.tools.map((t) => t.name) ?? [];
      expect(toolNames).toContain("archestra_pattern_single");
      expect(toolNames).toContain("archestrapatterntest");
      expect(toolNames).toContain("regular_pattern_tool");
      expect(toolNames).toContain("archestra__pattern_test_tool");
    });

    test("sortBy toolsCount includes all tools", async ({
      makeAdmin,
      makeTool,
      makeAgentTool,
      makeAgent,
      makeOrganization,
      makeMember,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      // Create two agents
      const agent1 = await makeAgent({
        organizationId: org.id,
        name: "Agent with mixed tools",
      });

      const agent2 = await makeAgent({
        organizationId: org.id,
        name: "Agent with single underscore",
      });

      // Give agent1: 1 regular + 5 archestra__ tools = 6 total
      const regularTool = await makeTool({
        name: "toolscount_regular_tool",
        description: "Regular tool",
        parameters: {},
      });
      await makeAgentTool(agent1.id, regularTool.id);

      for (let i = 0; i < 5; i++) {
        const tool = await makeTool({
          name: `archestra__toolscount_${i}`,
          description: `Archestra tool ${i}`,
          parameters: {},
        });
        await makeAgentTool(agent1.id, tool.id);
      }

      // Give agent2: 3 archestra_ (single underscore) tools = 3 total
      for (let i = 0; i < 3; i++) {
        const tool = await makeTool({
          name: `archestra_single_${i}`,
          description: `Single underscore tool ${i}`,
          parameters: {},
        });
        await makeAgentTool(agent2.id, tool.id);
      }

      // Sort by toolsCount descending
      const result = await AgentModel.findAllPaginated(
        { limit: 10, offset: 0 },
        { sortBy: "toolsCount", sortDirection: "desc" },
        {},
        admin.id,
        true,
      );

      const agent1Result = result.data.find(
        (a) => a.name === "Agent with mixed tools",
      );
      const agent2Result = result.data.find(
        (a) => a.name === "Agent with single underscore",
      );

      expect(agent1Result).toBeDefined();
      expect(agent2Result).toBeDefined();

      // agent1 should have 6 tools (1 regular + 5 archestra__)
      expect(agent1Result?.tools).toHaveLength(6);

      // agent2 should have 3 tools
      expect(agent2Result?.tools).toHaveLength(3);

      // agent1 should come before agent2 in sort order (6 > 3)
      const agent1Index = result.data.findIndex(
        (a) => a.name === "Agent with mixed tools",
      );
      const agent2Index = result.data.findIndex(
        (a) => a.name === "Agent with single underscore",
      );

      expect(agent1Index).toBeLessThan(agent2Index);
    });
  });

  describe("findById Junction Table", () => {
    test("findById returns tools from junction table", async ({
      makeTool,
      makeAgentTool,
      makeAgent,
    }) => {
      // Create an agent
      const agent = await makeAgent({
        name: "Test Agent",
      });

      // Add tools via the junction table (agent_tools)
      const tool1 = await makeTool({
        name: "junction_tool_1",
        description: "Tool 1",
        parameters: {},
      });
      const tool2 = await makeTool({
        name: "junction_tool_2",
        description: "Tool 2",
        parameters: {},
      });
      const tool3 = await makeTool({
        name: "junction_tool_3",
        description: "Tool 3",
        parameters: {},
      });

      await makeAgentTool(agent.id, tool1.id);
      await makeAgentTool(agent.id, tool2.id);
      await makeAgentTool(agent.id, tool3.id);

      // Retrieve the agent by ID
      const foundAgent = await AgentModel.findById(agent.id);

      expect(foundAgent).not.toBeNull();
      expect(foundAgent?.tools).toHaveLength(3);

      const toolNames = foundAgent?.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([
        "junction_tool_1",
        "junction_tool_2",
        "junction_tool_3",
      ]);
    });

    test("findById includes Archestra MCP tools", async ({
      makeTool,
      makeAgentTool,
      makeAgent,
    }) => {
      // Create an agent
      const agent = await makeAgent({
        name: "Test Agent",
      });

      // Add regular tools
      const regularTool1 = await makeTool({
        name: "findbyid_regular_tool_1",
        description: "Regular tool 1",
        parameters: {},
      });
      const regularTool2 = await makeTool({
        name: "findbyid_regular_tool_2",
        description: "Regular tool 2",
        parameters: {},
      });

      // Add Archestra tools
      const archestraTool1 = await makeTool({
        name: "archestra__findbyid_tool_1",
        description: "Archestra tool 1",
        parameters: {},
      });
      const archestraTool2 = await makeTool({
        name: "archestra__findbyid_tool_2",
        description: "Archestra tool 2",
        parameters: {},
      });

      await makeAgentTool(agent.id, regularTool1.id);
      await makeAgentTool(agent.id, regularTool2.id);
      await makeAgentTool(agent.id, archestraTool1.id);
      await makeAgentTool(agent.id, archestraTool2.id);

      // Retrieve the agent by ID
      const foundAgent = await AgentModel.findById(agent.id);

      expect(foundAgent).not.toBeNull();
      // Should include all 4 tools (2 regular + 2 Archestra)
      expect(foundAgent?.tools).toHaveLength(4);

      const toolNames = foundAgent?.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([
        "archestra__findbyid_tool_1",
        "archestra__findbyid_tool_2",
        "findbyid_regular_tool_1",
        "findbyid_regular_tool_2",
      ]);
    });

    test("findById returns empty tools array when agent has no tools", async ({
      makeAgent,
    }) => {
      // Create an agent with no tools
      const agent = await makeAgent({
        name: "No Tools Agent",
      });

      const foundAgent = await AgentModel.findById(agent.id);

      expect(foundAgent).not.toBeNull();
      expect(foundAgent?.tools).toHaveLength(0);
    });

    test("findById returns Archestra tools when agent has only Archestra tools", async ({
      makeTool,
      makeAgentTool,
      makeAgent,
    }) => {
      // Create an agent
      const agent = await makeAgent({
        name: "Archestra Only Agent",
      });

      // Add only Archestra tools
      const archestraTool = await makeTool({
        name: "archestra__some_tool",
        description: "Archestra tool",
        parameters: {},
      });
      await makeAgentTool(agent.id, archestraTool.id);

      const foundAgent = await AgentModel.findById(agent.id);

      expect(foundAgent).not.toBeNull();
      expect(foundAgent?.tools).toHaveLength(1);
      expect(foundAgent?.tools[0].name).toBe("archestra__some_tool");
    });
  });

  describe("Default Archestra Tools Assignment", () => {
    test("new agent has the default tools auto-assigned at creation", async ({
      seedAndAssignArchestraTools,
      makeAgent,
    }) => {
      // First seed Archestra tools (simulates app startup)
      const existingAgent = await makeAgent();
      await seedAndAssignArchestraTools(existingAgent.id);

      // Create a new agent — the creation-default set (shared composer) is
      // assigned server-side, matching the frontend form's pre-selection.
      const agent = await makeAgent({
        name: "Agent with Default Tools",
      });

      const toolNames = agent.tools.map((t) => t.name);
      expect(toolNames).toContain(TOOL_TODO_WRITE_FULL_NAME);

      // query_knowledge_sources is assigned too, but filtered from the
      // returned tools because the agent has no knowledge base assigned.
      expect(toolNames).not.toContain(TOOL_QUERY_KNOWLEDGE_SOURCES_FULL_NAME);
      const kbTool = await ToolModel.findByName(
        TOOL_QUERY_KNOWLEDGE_SOURCES_FULL_NAME,
      );
      const assignedIds = await AgentToolModel.findToolIdsByAgent(agent.id);
      expect(kbTool).not.toBeNull();
      expect(assignedIds).toContain(kbTool?.id);
    });

    test("new agent gets no default tools when they are not seeded yet", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({
        name: "Agent before seeding",
      });

      expect(await AgentToolModel.findToolIdsByAgent(agent.id)).toEqual([]);
    });
  });

  describe("Description", () => {
    test("can create an agent with description", async ({ makeAgent }) => {
      const agent = await makeAgent({
        name: "Described Agent",
        agentType: "agent",
        description: "An agent that helps with code review",
      });

      expect(agent.description).toBe("An agent that helps with code review");
    });

    test("description defaults to null", async ({ makeAgent }) => {
      const agent = await makeAgent({
        name: "Basic Agent",
        agentType: "agent",
      });

      expect(agent.description).toBeNull();
    });

    test("findById returns description", async ({ makeAgent }) => {
      const agent = await makeAgent({
        name: "Find Me Agent",
        agentType: "agent",
        description: "Test description",
      });

      const found = await AgentModel.findById(agent.id);
      expect(found).not.toBeNull();
      expect(found?.description).toBe("Test description");
    });

    test("update can modify description", async ({ makeAgent }) => {
      const agent = await makeAgent({
        name: "Updatable Agent",
        agentType: "agent",
        description: "Original description",
      });

      const updated = await AgentModel.update(agent.id, {
        description: "Updated description",
      });

      expect(updated?.description).toBe("Updated description");
    });

    test("findAll returns description for all agents", async ({
      makeAgent,
    }) => {
      await makeAgent({
        name: "Agent A",
        agentType: "agent",
        description: "Desc A",
      });
      await makeAgent({
        name: "Agent B",
        agentType: "agent",
      });

      const agents = await AgentModel.findAll();
      const agentA = agents.find((a) => a.name === "Agent A");
      const agentB = agents.find((a) => a.name === "Agent B");

      expect(agentA?.description).toBe("Desc A");
      expect(agentB?.description).toBeNull();
    });
  });

  describe("hasPlaywrightToolsAssigned", () => {
    test("returns false when no playwright tools are assigned", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({
        name: "No Playwright Agent",
      });

      const result = await AgentModel.hasPlaywrightToolsAssigned(agent.id);
      expect(result).toBe(false);
    });

    test("returns true when playwright tools are assigned", async ({
      makeTool,
      makeAgentTool,
      makeInternalMcpCatalog,
      makeAgent,
    }) => {
      const agent = await makeAgent({
        name: "Playwright Agent",
      });

      const catalog = await makeInternalMcpCatalog({
        id: PLAYWRIGHT_MCP_CATALOG_ID,
        name: "Playwright",
        serverType: "builtin",
      });

      const tool = await makeTool({
        name: "playwright__browser_snapshot",
        description: "Take a snapshot",
        parameters: {},
        catalogId: catalog.id,
      });

      await makeAgentTool(agent.id, tool.id);

      const result = await AgentModel.hasPlaywrightToolsAssigned(agent.id);
      expect(result).toBe(true);
    });
  });

  describe("getBuiltInAgent", () => {
    test("returns null when no built-in agent exists", async () => {
      const result = await AgentModel.getBuiltInAgent(
        BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION,
      );
      expect(result).toBeNull();
    });

    test("returns the built-in agent by config name", async ({ makeAgent }) => {
      await makeAgent({
        name: BUILT_IN_AGENT_NAMES.CONTEXT_COMPACTION,
        agentType: "agent",
        builtInAgentConfig: {
          name: BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION,
        },
      });

      const result = await AgentModel.getBuiltInAgent(
        BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION,
      );
      expect(result).not.toBeNull();
      expect(result?.name).toBe(BUILT_IN_AGENT_NAMES.CONTEXT_COMPACTION);
      expect(result?.builtInAgentConfig).toEqual(
        expect.objectContaining({
          name: BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION,
        }),
      );
    });

    test("does not return agents without built-in config", async ({
      makeAgent,
    }) => {
      await makeAgent({
        name: "Regular Agent",
        agentType: "agent",
      });

      const result = await AgentModel.getBuiltInAgent(
        BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION,
      );
      expect(result).toBeNull();
    });
  });

  describe("findAll with excludeBuiltIn", () => {
    test("excludes built-in agents when excludeBuiltIn is true", async ({
      makeAgent,
    }) => {
      await makeAgent({
        name: "Regular Agent",
        agentType: "agent",
      });
      await makeAgent({
        name: BUILT_IN_AGENT_NAMES.CONTEXT_COMPACTION,
        agentType: "agent",
        builtInAgentConfig: {
          name: BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION,
        },
      });

      const all = await AgentModel.findAll(undefined, true, {
        agentType: "agent",
      });
      expect(all).toHaveLength(2);

      const filtered = await AgentModel.findAll(undefined, true, {
        agentType: "agent",
        excludeBuiltIn: true,
      });
      expect(filtered).toHaveLength(1);
      expect(filtered[0].name).toBe("Regular Agent");
    });

    test("includes built-in agents when excludeBuiltIn is false", async ({
      makeAgent,
    }) => {
      await makeAgent({
        name: BUILT_IN_AGENT_NAMES.CONTEXT_COMPACTION,
        agentType: "agent",
        builtInAgentConfig: {
          name: BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION,
        },
      });

      const all = await AgentModel.findAll(undefined, true, {
        agentType: "agent",
      });
      expect(all).toHaveLength(1);
      expect(all[0].builtInAgentConfig).toBeTruthy();
    });

    test("hides built-in agents from non-admin users", async ({
      makeAgent,
    }) => {
      await makeAgent({
        name: "Regular Agent",
        agentType: "agent",
      });
      await makeAgent({
        name: BUILT_IN_AGENT_NAMES.CONTEXT_COMPACTION,
        agentType: "agent",
        builtInAgentConfig: {
          name: BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION,
        },
      });

      // Admin can see built-in agents
      const adminResults = await AgentModel.findAll(undefined, true, {
        agentType: "agent",
      });
      expect(adminResults).toHaveLength(2);

      // Non-admin cannot see built-in agents
      const nonAdminResults = await AgentModel.findAll(undefined, false, {
        agentType: "agent",
      });
      expect(nonAdminResults).toHaveLength(1);
      expect(nonAdminResults[0].name).toBe("Regular Agent");
    });

    test("findAllPaginated hides built-in agents from non-admin users", async ({
      makeAdmin,
      makeAgent,
      makeOrganization,
      makeMember,
    }) => {
      const admin = await makeAdmin();
      const org = await makeOrganization();
      await makeMember(admin.id, org.id, { role: "admin" });

      await makeAgent({
        organizationId: org.id,
        name: "Regular Agent",
        agentType: "agent",
      });
      await makeAgent({
        organizationId: org.id,
        name: BUILT_IN_AGENT_NAMES.CONTEXT_COMPACTION,
        agentType: "agent",
        builtInAgentConfig: {
          name: BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION,
        },
      });

      // Admin without scope filter excludes built-in agents by default
      const adminResults = await AgentModel.findAllPaginated(
        { limit: 20, offset: 0 },
        { sortBy: "createdAt", sortDirection: "desc" },
        { agentType: "agent" },
        admin.id,
        true,
      );
      expect(adminResults.data).toHaveLength(1);
      expect(adminResults.data[0].name).toBe("Regular Agent");

      // Admin with scope=built_in sees only built-in agents
      const builtInResults = await AgentModel.findAllPaginated(
        { limit: 20, offset: 0 },
        { sortBy: "createdAt", sortDirection: "desc" },
        { agentType: "agent", scope: "built_in" },
        admin.id,
        true,
      );
      expect(builtInResults.data).toHaveLength(1);
      expect(builtInResults.data[0].name).toBe(
        BUILT_IN_AGENT_NAMES.CONTEXT_COMPACTION,
      );

      // Non-admin cannot see built-in agents
      const nonAdminResults = await AgentModel.findAllPaginated(
        { limit: 20, offset: 0 },
        { sortBy: "createdAt", sortDirection: "desc" },
        { agentType: "agent" },
        admin.id,
        false,
      );
      expect(nonAdminResults.data).toHaveLength(1);
      expect(nonAdminResults.data[0].name).toBe("Regular Agent");
    });
  });

  describe("findAll with scope filter", () => {
    test("returns only org-scoped agents when scope is org", async ({
      makeAgent,
    }) => {
      await makeAgent({
        name: "Org Agent",
        agentType: "agent",
      });
      await makeAgent({
        name: "Personal Agent",
        agentType: "agent",
        access: "personal",
      });
      await makeAgent({
        name: "Team Agent",
        agentType: "agent",
        access: { teams: [] },
      });

      const results = await AgentModel.findAll(undefined, true, {
        agentType: "agent",
        scope: "org",
      });

      expect(results).toHaveLength(1);
      expect(results[0].name).toBe("Org Agent");
    });

    test("excludes personal and team agents when scope is org", async ({
      makeAgent,
    }) => {
      await makeAgent({
        name: "Personal Agent",
        agentType: "agent",
        access: "personal",
      });
      await makeAgent({
        name: "Team Agent",
        agentType: "agent",
        access: { teams: [] },
      });

      const results = await AgentModel.findAll(undefined, true, {
        agentType: "agent",
        scope: "org",
      });

      expect(results).toHaveLength(0);
    });

    test("excludes built-in agents when both scope and excludeBuiltIn are set", async ({
      makeAgent,
    }) => {
      await makeAgent({
        name: "Org Agent",
        agentType: "agent",
      });
      await makeAgent({
        name: BUILT_IN_AGENT_NAMES.CONTEXT_COMPACTION,
        agentType: "agent",
        builtInAgentConfig: {
          name: BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION,
        },
      });

      const results = await AgentModel.findAll(undefined, true, {
        agentType: "agent",
        scope: "org",
        excludeBuiltIn: true,
      });

      expect(results).toHaveLength(1);
      expect(results[0].name).toBe("Org Agent");
    });

    test("returns only personal agents when scope is personal", async ({
      makeAgent,
    }) => {
      await makeAgent({
        name: "Org Agent",
        agentType: "agent",
      });
      await makeAgent({
        name: "Personal Agent",
        agentType: "agent",
        access: "personal",
      });

      const results = await AgentModel.findAll(undefined, true, {
        agentType: "agent",
        scope: "personal",
      });

      expect(results).toHaveLength(1);
      expect(results[0].name).toBe("Personal Agent");
    });
  });

  describe("findMembersMissingPersonalChatAgents", () => {
    test("skips a live personal agent with any name while preserving the null default", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeAgent,
    }) => {
      const user = await makeUser();
      const org = await makeOrganization();
      await makeMember(user.id, org.id);
      const agent = await makeAgent({
        organizationId: org.id,
        authorId: user.id,
        agentType: "agent",
        name: "Renamed assistant",
        access: "personal",
        legacy: { scope: "org" },
      });
      expect(await AgentModel.findMembersMissingPersonalChatAgents()).toEqual(
        [],
      );
      expect(
        await AgentModel.ensurePersonalChatAgent({
          userId: user.id,
          organizationId: org.id,
        }),
      ).toBe(agent.id);
      expect(await MemberModel.getDefaultAgentId(user.id, org.id)).toBeNull();
    });

    test("creates only a missing assistant without claiming a deliberate default", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const missing = await makeUser();
      const chosen = await makeUser();
      await makeMember(missing.id, org.id);
      await makeMember(chosen.id, org.id);
      const shared = await makeAgent({
        organizationId: org.id,
        agentType: "agent",
        access: "org",
      });
      await MemberModel.setDefaultAgent(chosen.id, org.id, shared.id);
      const candidates =
        await AgentModel.findMembersMissingPersonalChatAgents();
      expect(candidates).toEqual([
        { userId: missing.id, organizationId: org.id },
      ]);
      for (const candidate of candidates)
        expect(
          await AgentModel.ensurePersonalChatAgent(candidate),
        ).not.toBeNull();
      expect(await AgentModel.findMembersMissingPersonalChatAgents()).toEqual(
        [],
      );
      expect(
        await MemberModel.getDefaultAgentId(missing.id, org.id),
      ).toBeNull();
      expect(await MemberModel.getDefaultAgentId(chosen.id, org.id)).toBe(
        shared.id,
      );
    });

    test("keeps deleted history eligible for the guard and skips it after restore", async ({
      makeUser,
      makeOrganization,
      makeMember,
    }) => {
      const user = await makeUser();
      const org = await makeOrganization();
      await makeMember(user.id, org.id);
      const params = { userId: user.id, organizationId: org.id };
      const id = await AgentModel.ensurePersonalChatAgent(params);
      if (!id) throw new Error("expected personal agent");
      await AgentModel.delete(id);
      expect(await AgentModel.findMembersMissingPersonalChatAgents()).toEqual([
        params,
      ]);
      expect(await AgentModel.ensurePersonalChatAgent(params)).toBeNull();
      await AgentModel.restore(id);
      expect(await AgentModel.findMembersMissingPersonalChatAgents()).toEqual(
        [],
      );
      expect(await AgentModel.ensurePersonalChatAgent(params)).toBe(id);
      expect(await MemberModel.getDefaultAgentId(user.id, org.id)).toBeNull();
    });

    test("does not substitute another organization, owner, agent type, audience or built-in", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const otherOrg = await makeOrganization();
      const owner = await makeUser();
      const expected: string[] = [];
      for (const kind of [
        "organization",
        "owner",
        "type",
        "audience",
        "built-in",
      ] as const) {
        const user = await makeUser();
        await makeMember(user.id, org.id);
        expected.push(user.id);
        await makeAgent({
          organizationId: kind === "organization" ? otherOrg.id : org.id,
          authorId: kind === "owner" ? owner.id : user.id,
          agentType: kind === "type" ? "mcp_gateway" : "agent",
          access: kind === "audience" ? "org" : "personal",
          ...(kind === "built-in"
            ? {
                builtInAgentConfig: {
                  name: BUILT_IN_AGENT_IDS.CONTEXT_COMPACTION,
                },
              }
            : {}),
        });
      }
      const candidates =
        await AgentModel.findMembersMissingPersonalChatAgents();
      expect(candidates.map((member) => member.userId).sort()).toEqual(
        expected.sort(),
      );
      for (const candidate of candidates)
        expect(
          await AgentModel.ensurePersonalChatAgent(candidate),
        ).not.toBeNull();
      expect(await AgentModel.findMembersMissingPersonalChatAgents()).toEqual(
        [],
      );
    });
  });

  describe("ensurePersonalChatAgent", () => {
    test("creates the personal agent and returns it, without claiming the member's default", async ({
      makeUser,
      makeOrganization,
      makeMember,
    }) => {
      const user = await makeUser();
      const org = await makeOrganization();
      await makeMember(user.id, org.id);

      const seededId = await AgentModel.ensurePersonalChatAgent({
        userId: user.id,
        organizationId: org.id,
      });
      if (!seededId) throw new Error("expected a seeded agent");

      // Seeding is not a choice: `members.default_agent_id` records only a
      // deliberate pick, so an organization default still reaches this member.
      expect(await MemberModel.getDefaultAgentId(user.id, org.id)).toBeNull();

      const agent = await AgentModel.findById(seededId, user.id, true);
      expect(agent).not.toBeNull();
      expect(agent?.name).toBe("My Assistant");
      expect(agent?.scope).toBe("personal");
      expect(agent?.agentType).toBe("agent");
      expect(agent?.authorId).toBe(user.id);
      // The personal assistant must reach every tool the user can access, which
      // only works through the search/run dispatch surface — so it is seeded
      // with dynamic tool access and the coerced search_and_run_only mode.
      expect(agent?.accessAllTools).toBe(true);
      expect(agent?.toolExposureMode).toBe("search_and_run_only");
    });

    test("is idempotent - second call does not create duplicate", async ({
      makeUser,
      makeOrganization,
      makeMember,
    }) => {
      const user = await makeUser();
      const org = await makeOrganization();
      await makeMember(user.id, org.id);

      const first = await AgentModel.ensurePersonalChatAgent({
        userId: user.id,
        organizationId: org.id,
      });

      const second = await AgentModel.ensurePersonalChatAgent({
        userId: user.id,
        organizationId: org.id,
      });

      expect(first).not.toBeNull();
      expect(second).toBe(first);

      // Should only have 1 agent total
      const agents = await AgentModel.findAll(user.id, true);
      const personalAgents = agents.filter(
        (a) => a.name === "My Assistant" && a.authorId === user.id,
      );
      expect(personalAgents).toHaveLength(1);
    });

    test("does not seed a second assistant, and leaves a chosen default alone", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeAgent,
    }) => {
      const user = await makeUser();
      const org = await makeOrganization();
      await makeMember(user.id, org.id);

      await AgentModel.ensurePersonalChatAgent({
        userId: user.id,
        organizationId: org.id,
      });

      // The member creates a second personal agent and picks it as their
      // default. Creating it must not claim the role by itself.
      const otherAgent = await makeAgent({
        name: "Other Agent",
        agentType: "agent",
        organizationId: org.id,
        authorId: user.id,
        access: "personal",
      });
      expect(await MemberModel.getDefaultAgentId(user.id, org.id)).toBeNull();
      await MemberModel.setDefaultAgent(user.id, org.id, otherAgent.id);

      await AgentModel.ensurePersonalChatAgent({
        userId: user.id,
        organizationId: org.id,
      });

      const assistants = (await AgentModel.findAll(user.id, true)).filter(
        (a) => a.name === "My Assistant" && a.authorId === user.id,
      );
      expect(assistants).toHaveLength(1);
      expect(await MemberModel.getDefaultAgentId(user.id, org.id)).toBe(
        otherAgent.id,
      );
    });

    test("assigns the default tools exactly once when the built-ins are seeded", async ({
      makeUser,
      makeOrganization,
      makeMember,
    }) => {
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      const user = await makeUser();
      const org = await makeOrganization();
      await makeMember(user.id, org.id);

      await AgentModel.ensurePersonalChatAgent({
        userId: user.id,
        organizationId: org.id,
      });

      const agentId = await AgentModel.ensurePersonalChatAgent({
        userId: user.id,
        organizationId: org.id,
      });
      if (!agentId) throw new Error("expected a seeded agent");

      // Defaults come from AgentModel.create (the seeding path no longer
      // assigns them itself) — present, and never duplicated.
      const toolIds = await AgentToolModel.findToolIdsByAgent(agentId);
      expect(new Set(toolIds).size).toBe(toolIds.length);

      const todoTool = await ToolModel.findByName(TOOL_TODO_WRITE_FULL_NAME);
      expect(todoTool).not.toBeNull();
      expect(toolIds).toContain(todoTool?.id);
    });

    test("creates separate agents per organization for multi-org users", async ({
      makeUser,
      makeOrganization,
      makeMember,
    }) => {
      const user = await makeUser();
      const org1 = await makeOrganization();
      const org2 = await makeOrganization();
      await makeMember(user.id, org1.id);
      await makeMember(user.id, org2.id);

      const seeded1 = await AgentModel.ensurePersonalChatAgent({
        userId: user.id,
        organizationId: org1.id,
      });
      const seeded2 = await AgentModel.ensurePersonalChatAgent({
        userId: user.id,
        organizationId: org2.id,
      });

      expect(seeded1).not.toBeNull();
      expect(seeded2).not.toBeNull();
      expect(seeded1).not.toBe(seeded2);
    });
  });

  describe("ensurePersonalMcpGateway", () => {
    test("creates a personal mcp_gateway with the expected fields when none exists", async ({
      makeUser,
      makeOrganization,
      makeMember,
    }) => {
      const user = await makeUser();
      const org = await makeOrganization();
      await makeMember(user.id, org.id);

      const gateway = await AgentModel.ensurePersonalMcpGateway({
        userId: user.id,
        organizationId: org.id,
      });

      expect(gateway.name).toBe("My Gateway");
      expect(gateway.agentType).toBe("mcp_gateway");
      expect(gateway.scope).toBe("personal");
      expect(gateway.isPersonalGateway).toBe(true);
      expect(gateway.authorId).toBe(user.id);
      expect(gateway.organizationId).toBe(org.id);
      // Personal gateways default to "All" mode, which coerces toolExposureMode
      // to the search_tools/run_tool dispatch surface.
      expect(gateway.accessAllTools).toBe(true);
      expect(gateway.toolExposureMode).toBe("search_and_run_only");
    });

    test("is idempotent within the same (user, org) - second call returns the same row", async ({
      makeUser,
      makeOrganization,
      makeMember,
    }) => {
      const user = await makeUser();
      const org = await makeOrganization();
      await makeMember(user.id, org.id);

      const first = await AgentModel.ensurePersonalMcpGateway({
        userId: user.id,
        organizationId: org.id,
      });
      const second = await AgentModel.ensurePersonalMcpGateway({
        userId: user.id,
        organizationId: org.id,
      });

      expect(first.id).toBe(second.id);

      const allAgents = await AgentModel.findAll(user.id, true);
      const personalGateways = allAgents.filter(
        (a) =>
          a.agentType === "mcp_gateway" &&
          a.isPersonalGateway === true &&
          a.authorId === user.id,
      );
      expect(personalGateways).toHaveLength(1);
    });
  });

  describe("bulkBackfillPersonalMcpGateways", () => {
    test("creates rows for members who lack a personal gateway and is idempotent on a second call", async ({
      makeUser,
      makeOrganization,
      makeMember,
    }) => {
      const org = await makeOrganization();
      const userA = await makeUser();
      const userB = await makeUser();
      await makeMember(userA.id, org.id);
      await makeMember(userB.id, org.id);

      const firstCount = await AgentModel.bulkBackfillPersonalMcpGateways();
      expect(firstCount).toBeGreaterThanOrEqual(2);

      const gatewayA = await AgentModel.getPersonalMcpGateway(userA.id, org.id);
      const gatewayB = await AgentModel.getPersonalMcpGateway(userB.id, org.id);
      expect(gatewayA?.isPersonalGateway).toBe(true);
      expect(gatewayB?.isPersonalGateway).toBe(true);
      expect(gatewayA?.id).not.toBe(gatewayB?.id);
      // The bulk-backfill path must produce the same "All" mode defaults as
      // ensurePersonalMcpGateway, even though it bypasses AgentModel.create.
      expect(gatewayA?.accessAllTools).toBe(true);
      expect(gatewayA?.toolExposureMode).toBe("search_and_run_only");
      expect(gatewayB?.accessAllTools).toBe(true);
      expect(gatewayB?.toolExposureMode).toBe("search_and_run_only");

      const secondCount = await AgentModel.bulkBackfillPersonalMcpGateways();
      expect(secondCount).toBe(0);

      const stillGatewayA = await AgentModel.getPersonalMcpGateway(
        userA.id,
        org.id,
      );
      const stillGatewayB = await AgentModel.getPersonalMcpGateway(
        userB.id,
        org.id,
      );
      expect(stillGatewayA?.id).toBe(gatewayA?.id);
      expect(stillGatewayB?.id).toBe(gatewayB?.id);
    });

    // One INSERT for this many members overflows the stack while Drizzle
    // builds it, and then no member gets a gateway.
    test("creates a gateway for every member of a large organization", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization();
      // Without the exclusion pre-fill, which its own test covers.
      await db
        .update(schema.organizationsTable)
        .set({ defaultPersonalAgentAccessAllTools: false })
        .where(eq(schema.organizationsTable.id, org.id));
      await seedMembers(org.id, 5_000);

      expect(
        await AgentModel.bulkBackfillPersonalMcpGateways(),
      ).toBeGreaterThanOrEqual(5_000);
      expect(await AgentModel.bulkBackfillPersonalMcpGateways()).toBe(0);
    });

    test("pre-fills the exclusions of hundreds of gateways", async ({
      makeOrganization,
    }) => {
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      const org = await makeOrganization();
      await seedMembers(org.id, 600);

      expect(
        await AgentModel.bulkBackfillPersonalMcpGateways(),
      ).toBeGreaterThanOrEqual(600);

      const perGateway = await db
        .select({
          agentId: schema.agentsTable.id,
          excluded: sql<number>`count(${schema.agentExcludedToolsTable.toolId})::int`,
        })
        .from(schema.agentsTable)
        .leftJoin(
          schema.agentExcludedToolsTable,
          eq(schema.agentExcludedToolsTable.agentId, schema.agentsTable.id),
        )
        .where(eq(schema.agentsTable.organizationId, org.id))
        .groupBy(schema.agentsTable.id);
      expect(perGateway).toHaveLength(600);
      // Every gateway has the same exclusions, the last batch's too.
      expect(new Set(perGateway.map((row) => row.excluded)).size).toBe(1);
      expect(perGateway[0].excluded).toBeGreaterThan(0);
    });

    async function seedMembers(organizationId: string, count: number) {
      await db.execute(sql`
        INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
        SELECT 'bulk-' || g, 'Bulk member ' || g, 'bulk-' || g || '@example.com', true, now(), now()
        FROM generate_series(1, ${count}::int) g`);
      await db.execute(sql`
        INSERT INTO member (id, organization_id, user_id, role, created_at)
        SELECT 'bulk-member-' || g, ${organizationId}, 'bulk-' || g, 'member', now()
        FROM generate_series(1, ${count}::int) g`);
    }
  });

  describe("getDeploymentLlmProxy", () => {
    test("provisions the first organization's proxy even when another organization already has one", async ({
      makeOrganization,
    }) => {
      const first = await makeOrganization();
      const second = await makeOrganization();
      await db
        .update(schema.organizationsTable)
        .set({ createdAt: new Date("2000-01-01T00:00:00Z") })
        .where(eq(schema.organizationsTable.id, first.id));
      await db
        .update(schema.organizationsTable)
        .set({ createdAt: new Date("2001-01-01T00:00:00Z") })
        .where(eq(schema.organizationsTable.id, second.id));
      const other = await AgentModel.getOrgLlmProxy(second.id);

      const created = await AgentModel.getDeploymentLlmProxy();
      expect(created?.organizationId).toBe(first.id);
      expect(created?.id).not.toBe(other.id);
      expect((await AgentModel.getDeploymentLlmProxy())?.id).toBe(created?.id);
    });
  });

  describe("getOrgLlmProxy", () => {
    test("creates the organization's LLM Proxy on first call and returns the same row after", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization();

      const first = await AgentModel.getOrgLlmProxy(org.id);
      expect(first.name).toBe("LLM Proxy");
      expect(first.agentType).toBe("llm_proxy");
      expect(first.scope).toBe("org");
      expect(first.isDefault).toBe(true);
      expect(first.organizationId).toBe(org.id);

      const second = await AgentModel.getOrgLlmProxy(org.id);
      expect(second.id).toBe(first.id);
    });

    test("concurrent calls settle on a single row", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization();

      const [a, b] = await Promise.all([
        AgentModel.getOrgLlmProxy(org.id),
        AgentModel.getOrgLlmProxy(org.id),
      ]);
      expect(a.id).toBe(b.id);

      // Race safety comes from the partial unique index
      // `agents_org_default_llm_proxy_idx`: at most one live default
      // llm_proxy row per organization.
      const rows = await db
        .select({ id: schema.agentsTable.id })
        .from(schema.agentsTable)
        .where(
          and(
            eq(schema.agentsTable.organizationId, org.id),
            eq(schema.agentsTable.agentType, "llm_proxy"),
          ),
        );
      expect(rows).toHaveLength(1);
    });
  });

  describe("findByIdsForPermissionCheck", () => {
    test("reads the audience and teams from the agent's own grants", async ({
      makeAgent,
      makeOrganization,
      makeMember,
      makeUser,
      makeTeam,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id);
      const team = await makeTeam(org.id, user.id, { name: "Eng" });

      const agent = await makeAgent({
        name: "Perm Check Agent",
        agentType: "profile",
        access: { teams: [team.id] },
        organizationId: org.id,
        authorId: user.id,
      });

      const entry = (
        await AgentModel.findByIdsForPermissionCheck([agent.id])
      ).get(agent.id);
      expect(entry?.agentType).toBe("profile");
      expect(entry?.scope).toBe("team");
      expect(entry?.authorId).toBe(user.id);
      expect(entry?.teamIds).toEqual([team.id]);

      // A grant to a role puts the agent in front of the organization, and
      // the retired scope column has no say.
      const key = {
        organizationId: org.id,
        resource: "agent" as const,
        scope: agent.id,
      };
      const policy = await ResourcePermissionPolicyModel.find(key);
      await ResourcePermissionPolicyModel.replace({
        ...key,
        revision: policy?.revision ?? 0,
        grants: [
          ...(policy?.grants ?? []),
          { subject: { type: "role", id: "member" }, actions: ["read", "use"] },
        ],
      });
      expect(
        (await AgentModel.findByIdsForPermissionCheck([agent.id])).get(agent.id)
          ?.scope,
      ).toBe("org");
    });

    test("returns multiple agents in a single batch", async ({ makeAgent }) => {
      const agent1 = await makeAgent({ name: "Agent A", agentType: "agent" });
      const agent2 = await makeAgent({
        name: "Agent B",
        agentType: "llm_proxy",
      });
      const agent3 = await makeAgent({
        name: "Agent C",
        agentType: "mcp_gateway",
      });

      const result = await AgentModel.findByIdsForPermissionCheck([
        agent1.id,
        agent2.id,
        agent3.id,
      ]);

      expect(result.size).toBe(3);
      expect(result.get(agent1.id)?.agentType).toBe("agent");
      expect(result.get(agent2.id)?.agentType).toBe("llm_proxy");
      expect(result.get(agent3.id)?.agentType).toBe("mcp_gateway");
    });

    test("returns empty map for empty input", async () => {
      const result = await AgentModel.findByIdsForPermissionCheck([]);
      expect(result.size).toBe(0);
    });

    test("omits non-existent agent IDs from result", async ({ makeAgent }) => {
      const agent = await makeAgent({ name: "Exists" });

      const result = await AgentModel.findByIdsForPermissionCheck([
        agent.id,
        "00000000-0000-0000-0000-000000000000",
      ]);

      expect(result.size).toBe(1);
      expect(result.has(agent.id)).toBe(true);
      expect(result.has("00000000-0000-0000-0000-000000000000")).toBe(false);
    });

    test("returns multiple team IDs when agent has multiple teams", async ({
      makeAgent,
      makeOrganization,
      makeMember,
      makeUser,
      makeTeam,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id);
      const team1 = await makeTeam(org.id, user.id, { name: "Frontend" });
      const team2 = await makeTeam(org.id, user.id, { name: "Backend" });

      const agent = await makeAgent({
        name: "Multi-Team Agent",
        organizationId: org.id,
        access: { teams: [team1.id, team2.id] },
      });

      const result = await AgentModel.findByIdsForPermissionCheck([agent.id]);

      const entry = result.get(agent.id);
      expect(entry).toBeDefined();
      expect(entry?.teamIds).toHaveLength(2);
      expect(entry?.teamIds).toContain(team1.id);
      expect(entry?.teamIds).toContain(team2.id);
    });

    test("returns empty teamIds for agent with no teams", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "No Teams Agent" });

      const result = await AgentModel.findByIdsForPermissionCheck([agent.id]);

      expect(result.get(agent.id)?.teamIds).toEqual([]);
    });

    test("returns null authorId for agent without an author", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({ name: "No Author" });

      const result = await AgentModel.findByIdsForPermissionCheck([agent.id]);

      expect(result.get(agent.id)?.authorId).toBeNull();
    });
  });

  describe("slug generation", () => {
    test("generates slug from name for mcp_gateway", async ({ makeAgent }) => {
      const agent = await makeAgent({
        name: "My Test Gateway",
        agentType: "mcp_gateway",
      });

      expect(agent.slug).toBe("my-test-gateway");
    });

    test("does not generate slug for non-mcp_gateway agents", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({
        name: "My Agent",
        agentType: "agent",
      });

      expect(agent.slug).toBeNull();
    });

    test("generates unique slug when name collides", async ({ makeAgent }) => {
      const agent1 = await makeAgent({
        name: "Duplicate Name",
        agentType: "mcp_gateway",
      });
      const agent2 = await makeAgent({
        name: "Duplicate Name",
        agentType: "mcp_gateway",
      });

      expect(agent1.slug).toBe("duplicate-name");
      expect(agent2.slug).not.toBe(agent1.slug);
      expect(agent2.slug).toMatch(/^duplicate-name-[a-f0-9]{6}$/);
    });

    test("handles special characters in name", async ({ makeAgent }) => {
      const agent = await makeAgent({
        name: "Test @#$ Gateway!",
        agentType: "mcp_gateway",
      });

      expect(agent.slug).toBe("test-gateway");
    });

    test("frees slug for reuse after soft-delete (Bucket B)", async ({
      makeAgent,
    }) => {
      const original = await makeAgent({
        name: "Reusable Gateway",
        agentType: "mcp_gateway",
      });
      expect(original.slug).toBe("reusable-gateway");

      await AgentModel.delete(original.id);

      const reused = await makeAgent({
        name: "Reusable Gateway",
        agentType: "mcp_gateway",
      });
      expect(reused.slug).toBe("reusable-gateway");
      expect(reused.id).not.toBe(original.id);
    });
  });

  describe("soft-delete", () => {
    test("delete sets deletedAt and removes the agent from findAll", async ({
      makeAgent,
    }) => {
      await makeAgent({
        name: "Keeper",
      });
      const target = await makeAgent({
        name: "To Delete",
      });

      await AgentModel.delete(target.id);

      const all = await AgentModel.findAll();
      expect(all.map((a) => a.id)).not.toContain(target.id);

      const [row] = await db
        .select()
        .from(schema.agentsTable)
        .where(eq(schema.agentsTable.id, target.id));
      expect(row.deletedAt).toBeInstanceOf(Date);
    });

    test("hardDelete physically removes the row", async ({ makeAgent }) => {
      const agent = await makeAgent({
        name: "Purge Me",
      });

      await AgentModel.hardDelete(agent.id);

      const rows = await db
        .select()
        .from(schema.agentsTable)
        .where(eq(schema.agentsTable.id, agent.id));
      expect(rows).toHaveLength(0);
    });

    test("active lookup helpers exclude soft-deleted agents", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const organization = await makeOrganization();
      const active = await makeAgent({
        name: "Active Agent",
        organizationId: organization.id,
      });
      const deleted = await makeAgent({
        name: "Deleted Agent",
        organizationId: organization.id,
      });

      await AgentModel.delete(deleted.id);

      await expect(
        AgentModel.existsInOrganization({
          id: deleted.id,
          organizationId: organization.id,
        }),
      ).resolves.toBe(false);
      await expect(
        AgentModel.findOrganizationId(deleted.id),
      ).resolves.toBeNull();
      await expect(
        AgentModel.findIdentityProviderId(deleted.id),
      ).resolves.toBeNull();
      await expect(
        AgentModel.findDelegationTarget(deleted.id),
      ).resolves.toBeNull();
      await expect(
        AgentModel.findIdsByOrganizationId(organization.id),
      ).resolves.toEqual([active.id]);
    });

    test("findAccessibleIdsForUser excludes soft-deleted agents", async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeTeam,
      makeAgent,
    }) => {
      const user = await makeUser();
      const organization = await makeOrganization();
      await makeMember(user.id, organization.id);
      const team = await makeTeam(organization.id, user.id);

      const visibleOrgAgent = await makeAgent({
        name: "Visible Org Agent",
        organizationId: organization.id,
      });
      const deletedOrgAgent = await makeAgent({
        name: "Deleted Org Agent",
        organizationId: organization.id,
      });
      const deletedTeamAgent = await makeAgent({
        name: "Deleted Team Agent",
        organizationId: organization.id,
        access: { teams: [team.id] },
      });

      await AgentModel.delete(deletedOrgAgent.id);
      await AgentModel.delete(deletedTeamAgent.id);

      const accessibleIds = await AgentModel.findAccessibleIdsForUser(user.id);

      expect(accessibleIds).toContain(visibleOrgAgent.id);
      expect(accessibleIds).not.toContain(deletedOrgAgent.id);
      expect(accessibleIds).not.toContain(deletedTeamAgent.id);
    });
  });

  describe("resolveIdFromIdOrSlug", () => {
    test("returns null for non-existent UUID", async () => {
      const uuid = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
      const result = await AgentModel.resolveIdFromIdOrSlug(uuid);
      expect(result).toBeNull();
    });

    test("returns ID for existing UUID", async ({ makeAgent }) => {
      const agent = await makeAgent({
        name: "UUID Resolve Test",
        agentType: "mcp_gateway",
      });
      const result = await AgentModel.resolveIdFromIdOrSlug(agent.id);
      expect(result).toBe(agent.id);
    });

    test("resolves slug to agent ID", async ({ makeAgent }) => {
      const agent = await makeAgent({
        name: "Slug Resolve Test",
        agentType: "mcp_gateway",
      });

      expect(agent.slug).not.toBeNull();
      const result = await AgentModel.resolveIdFromIdOrSlug(
        agent.slug as string,
      );
      expect(result).toBe(agent.id);
    });

    test("returns null for non-existent slug", async () => {
      const result =
        await AgentModel.resolveIdFromIdOrSlug("non-existent-slug");
      expect(result).toBeNull();
    });

    test("does not cache misses: a slug resolves as soon as its agent exists", async ({
      makeAgent,
    }) => {
      expect(await AgentModel.resolveIdFromIdOrSlug("late-agent")).toBeNull();

      const agent = await makeAgent({
        name: "Late Agent",
        slug: "late-agent",
        agentType: "mcp_gateway",
      });

      expect(await AgentModel.resolveIdFromIdOrSlug("late-agent")).toBe(
        agent.id,
      );
    });

    test("tolerates bounded staleness: a cached slug survives deletion until the TTL", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({
        name: "Cached Then Deleted",
        agentType: "mcp_gateway",
      });
      const slug = agent.slug as string;

      expect(await AgentModel.resolveIdFromIdOrSlug(slug)).toBe(agent.id);

      await AgentModel.delete(agent.id);

      // Still served from the process-local cache — the documented tradeoff:
      // downstream agent loads are what reject requests for deleted agents.
      expect(await AgentModel.resolveIdFromIdOrSlug(slug)).toBe(agent.id);

      // Once the cache is cleared (as the TTL would), the miss is visible.
      AgentModel.clearResolveIdCache();
      expect(await AgentModel.resolveIdFromIdOrSlug(slug)).toBeNull();
    });
  });

  describe("passthroughHeaders", () => {
    test("persists passthrough headers on create", async ({ makeAgent }) => {
      const agent = await makeAgent({
        name: "Gateway With Headers",
        agentType: "mcp_gateway",
        passthroughHeaders: ["x-correlation-id", "x-tenant-id"],
      });

      expect(agent.passthroughHeaders).toEqual([
        "x-correlation-id",
        "x-tenant-id",
      ]);

      const fetched = await AgentModel.findById(agent.id);
      expect(fetched?.passthroughHeaders).toEqual([
        "x-correlation-id",
        "x-tenant-id",
      ]);
    });

    test("persists passthrough headers on update", async ({ makeAgent }) => {
      const agent = await makeAgent({
        name: "Gateway Update Headers",
        agentType: "mcp_gateway",
      });

      expect(agent.passthroughHeaders).toBeNull();

      const updated = await AgentModel.update(agent.id, {
        passthroughHeaders: ["x-request-id"],
      });

      expect(updated?.passthroughHeaders).toEqual(["x-request-id"]);

      const fetched = await AgentModel.findById(agent.id);
      expect(fetched?.passthroughHeaders).toEqual(["x-request-id"]);
    });
  });

  describe("findGatewayAgentById", () => {
    test("reads changed configuration and sorted labels on the next lookup", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({
        agentType: "mcp_gateway",
        passthroughHeaders: ["x-before"],
        labels: [{ key: "environment", value: "before" }],
      });
      expect((await AgentModel.findGatewayAgentById(agent.id))?.labels).toEqual(
        [expect.objectContaining({ key: "environment", value: "before" })],
      );

      await AgentModel.update(agent.id, {
        passthroughHeaders: ["x-after"],
        labels: [
          { key: "zone", value: "west" },
          { key: "environment", value: "after" },
        ],
      });
      const changed = await AgentModel.findGatewayAgentById(agent.id);
      expect(changed?.passthroughHeaders).toEqual(["x-after"]);
      expect(changed?.labels).toEqual([
        expect.objectContaining({ key: "environment", value: "after" }),
        expect.objectContaining({ key: "zone", value: "west" }),
      ]);
    });

    test("returns the scalar gateway config and labels without full hydration", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({
        name: "Gateway Hot Path",
        agentType: "mcp_gateway",
        passthroughHeaders: ["x-correlation-id"],
        labels: [{ key: "environment", value: "production" }],
      });

      const fetched = await AgentModel.findGatewayAgentById(agent.id);

      expect(fetched?.id).toBe(agent.id);
      expect(fetched?.name).toBe("Gateway Hot Path");
      expect(fetched?.agentType).toBe("mcp_gateway");
      expect(fetched?.passthroughHeaders).toEqual(["x-correlation-id"]);
      expect(fetched?.labels).toEqual([
        expect.objectContaining({ key: "environment", value: "production" }),
      ]);
    });

    test("returns null for a soft-deleted agent", async ({ makeAgent }) => {
      const agent = await makeAgent({
        name: "Soon Deleted Gateway",
        agentType: "mcp_gateway",
      });

      await AgentModel.delete(agent.id);

      await expect(
        AgentModel.findGatewayAgentById(agent.id),
      ).resolves.toBeNull();
    });
  });

  describe("accessAllTools / toolExposureMode normalization", () => {
    test("create coerces toolExposureMode to search_and_run_only when accessAllTools is true", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({
        name: "All Tools Agent",
        accessAllTools: true,
        toolExposureMode: "full",
      });

      expect(agent.accessAllTools).toBe(true);
      expect(agent.toolExposureMode).toBe("search_and_run_only");
    });

    test("create leaves toolExposureMode untouched when accessAllTools is false", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({
        name: "Custom Tools Agent",
        accessAllTools: false,
        toolExposureMode: "full",
      });

      expect(agent.toolExposureMode).toBe("full");
    });

    test("update coerces toolExposureMode to search_and_run_only when accessAllTools is enabled", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({
        name: "Agent",
        accessAllTools: false,
        toolExposureMode: "full",
      });

      const updated = await AgentModel.update(agent.id, {
        accessAllTools: true,
      });

      expect(updated?.toolExposureMode).toBe("search_and_run_only");
    });

    test("update keeps an all-tools agent on search_and_run_only even when full is requested", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({
        name: "Agent",
        accessAllTools: true,
      });

      const updated = await AgentModel.update(agent.id, {
        toolExposureMode: "full",
      });

      expect(updated?.toolExposureMode).toBe("search_and_run_only");
    });
  });

  describe("All-tools exclusion pre-fill", () => {
    /** Id of a seeded built-in tool, by its full (default-prefixed) name. */
    async function builtInToolId(name: string): Promise<string> {
      const tool = await ToolModel.findByName(name);
      if (!tool) throw new Error(`Built-in tool not seeded: ${name}`);
      return tool.id;
    }

    test("create with accessAllTools pre-fills exclusions for unassigned built-ins only", async ({
      makeOrganization,
      makeAgent,
    }) => {
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      const org = await makeOrganization();
      // Opt the org into skill tools so create auto-assigns them — assigned at
      // creation, they must NOT be pre-excluded.
      await OrganizationModel.patch(org.id, { skillToolsEnabled: true });

      const agent = await makeAgent({
        name: "All Tools Prefill Agent",
        organizationId: org.id,
        accessAllTools: true,
      });

      expect(agent.accessAllTools).toBe(true);
      expect(agent.toolExposureMode).toBe("search_and_run_only");

      const excluded = new Set(
        await AgentExcludedToolModel.findToolIdsByAgent(agent.id),
      );
      expect(excluded.size).toBeGreaterThan(0);
      // Unassigned management built-in → excluded.
      expect(
        excluded.has(await builtInToolId(TOOL_CREATE_AGENT_FULL_NAME)),
      ).toBe(true);
      // Exempt dispatch surface → never excluded.
      expect(
        excluded.has(await builtInToolId(TOOL_SEARCH_TOOLS_FULL_NAME)),
      ).toBe(false);
      expect(excluded.has(await builtInToolId(TOOL_RUN_TOOL_FULL_NAME))).toBe(
        false,
      );
      // Auto-assigned at creation (skill tools) → not excluded.
      expect(
        excluded.has(await builtInToolId(TOOL_LIST_SKILLS_FULL_NAME)),
      ).toBe(false);
    });

    test("create in All mode does not pre-exclude the creation-default tools", async ({
      makeOrganization,
      makeAgent,
    }) => {
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      const org = await makeOrganization();

      const agent = await makeAgent({
        name: "All Tools Defaults Agent",
        organizationId: org.id,
        accessAllTools: true,
      });

      const excluded = new Set(
        await AgentExcludedToolModel.findToolIdsByAgent(agent.id),
      );
      // The default tools are assigned during create, BEFORE the flip-last
      // pre-fill runs — assigned tools are never pre-excluded.
      for (const fullName of [
        TOOL_TODO_WRITE_FULL_NAME,
        TOOL_QUERY_KNOWLEDGE_SOURCES_FULL_NAME,
      ]) {
        expect(excluded.has(await builtInToolId(fullName))).toBe(false);
      }
    });

    test("create with accessAllTools=false pre-fills nothing", async ({
      makeAgent,
    }) => {
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      const agent = await makeAgent({ accessAllTools: false });
      expect(await AgentExcludedToolModel.findToolIdsByAgent(agent.id)).toEqual(
        [],
      );
    });

    test("create with skipExclusionPrefill leaves the exclusion list empty but still enables All mode", async () => {
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      const agent = await AgentModel.create(
        { name: "Skip Prefill Agent", teams: [], accessAllTools: true },
        undefined,
        { skipExclusionPrefill: true, ...accessGrants("org") },
      );

      expect(agent.accessAllTools).toBe(true);
      expect(agent.toolExposureMode).toBe("search_and_run_only");
      expect(await AgentExcludedToolModel.findToolIdsByAgent(agent.id)).toEqual(
        [],
      );
    });

    test("update switching accessAllTools off→on runs the pre-fill", async ({
      makeAgent,
    }) => {
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      const agent = await makeAgent({ accessAllTools: false });
      expect(await AgentExcludedToolModel.findToolIdsByAgent(agent.id)).toEqual(
        [],
      );

      await AgentModel.update(agent.id, { accessAllTools: true });

      const excluded = new Set(
        await AgentExcludedToolModel.findToolIdsByAgent(agent.id),
      );
      expect(
        excluded.has(await builtInToolId(TOOL_CREATE_AGENT_FULL_NAME)),
      ).toBe(true);
      expect(
        excluded.has(await builtInToolId(TOOL_SEARCH_TOOLS_FULL_NAME)),
      ).toBe(false);
    });

    test("on→on update re-runs no pre-fill and leaves manual exclusion rows untouched", async ({
      makeAgent,
    }) => {
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      const agent = await makeAgent({ accessAllTools: true });

      // Manually un-exclude one pre-filled built-in; an on→on update must not
      // disturb the curated exclusion rows.
      const unExcludedId = await builtInToolId(TOOL_CREATE_AGENT_FULL_NAME);
      const remaining = (
        await AgentExcludedToolModel.findToolIdsByAgent(agent.id)
      ).filter((id) => id !== unExcludedId);
      await AgentExcludedToolModel.replaceForAgent(agent.id, remaining);

      await AgentModel.update(agent.id, {
        accessAllTools: true,
        name: "Still All Tools",
      });

      expect(await AgentExcludedToolModel.findToolIdsByAgent(agent.id)).toEqual(
        [...remaining].sort(),
      );
    });

    test("switching off and back on re-excludes a manually un-excluded built-in", async ({
      makeAgent,
    }) => {
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      const agent = await makeAgent({ accessAllTools: true });

      const unExcludedId = await builtInToolId(TOOL_CREATE_AGENT_FULL_NAME);
      const remaining = (
        await AgentExcludedToolModel.findToolIdsByAgent(agent.id)
      ).filter((id) => id !== unExcludedId);
      await AgentExcludedToolModel.replaceForAgent(agent.id, remaining);

      // Switching off never touches the (now inert) exclusion rows.
      await AgentModel.update(agent.id, { accessAllTools: false });
      expect(await AgentExcludedToolModel.findToolIdsByAgent(agent.id)).toEqual(
        [...remaining].sort(),
      );

      // Switching back on re-runs the pre-fill: the un-excluded built-in is
      // excluded again.
      await AgentModel.update(agent.id, { accessAllTools: true });
      const excluded = new Set(
        await AgentExcludedToolModel.findToolIdsByAgent(agent.id),
      );
      expect(excluded.has(unExcludedId)).toBe(true);
    });

    test("bulkBackfillPersonalMcpGateways pre-fills the created gateways", async ({
      makeOrganization,
      makeUser,
      makeMember,
    }) => {
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id);

      const created = await AgentModel.bulkBackfillPersonalMcpGateways();
      expect(created).toBeGreaterThanOrEqual(1);

      const gateway = await AgentModel.getPersonalMcpGateway(user.id, org.id);
      expect(gateway).not.toBeNull();
      if (!gateway) throw new Error("gateway should exist");
      expect(gateway.accessAllTools).toBe(true);

      const excluded = new Set(
        await AgentExcludedToolModel.findToolIdsByAgent(gateway.id),
      );
      expect(
        excluded.has(await builtInToolId(TOOL_CREATE_AGENT_FULL_NAME)),
      ).toBe(true);
      expect(
        excluded.has(await builtInToolId(TOOL_SEARCH_TOOLS_FULL_NAME)),
      ).toBe(false);
    });

    test("cloneAgent copies the source's exclusions verbatim instead of pre-filling", async ({
      makeAgent,
      makeUser,
    }) => {
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      const user = await makeUser();
      const source = await makeAgent({ accessAllTools: true });

      // Curate the source's exclusions down to a single row; the clone must
      // mirror exactly that, not a fresh pre-fill.
      const keptId = await builtInToolId(TOOL_CREATE_AGENT_FULL_NAME);
      await AgentExcludedToolModel.replaceForAgent(source.id, [keptId]);

      const clone = await AgentModel.cloneAgent({
        sourceId: source.id,
        userId: user.id,
      });

      expect(await AgentExcludedToolModel.findToolIdsByAgent(clone.id)).toEqual(
        [keptId],
      );
    });
  });

  describe("lastUsedAt", () => {
    const at = (isoDay: string) => new Date(`2026-08-${isoDay}T00:00:00.000Z`);

    // Rows inserted directly, then stamped the way the log writers do.
    const seedMcpCall = async (agentId: string, createdAt: Date) => {
      await db.insert(schema.mcpToolCallsTable).values({
        agentId,
        mcpServerName: "test-server",
        method: "tools/call",
        createdAt,
      });
      await AgentUsageModel.recordUse({ agentId, usedAt: createdAt });
    };

    const seedInteraction = async (profileId: string, createdAt: Date) => {
      await db.insert(schema.interactionsTable).values({
        profileId,
        request: {
          model: "claude-sonnet-5",
          messages: [{ role: "user", content: "hello" }],
        } as unknown as InteractionRequest,
        response: {
          id: "resp",
          content: [{ type: "text", text: "hi" }],
        } as unknown as InteractionResponse,
        type: "anthropic:messages",
        createdAt,
      });
      await AgentUsageModel.recordUse({
        agentId: profileId,
        usedAt: createdAt,
      });
    };

    const lastUsedOf = async (name: string) => {
      const result = await AgentModel.findAllPaginated({
        limit: 50,
        offset: 0,
      });
      return result.data.find((agent) => agent.name === name)?.lastUsedAt;
    };

    test("is null for an agent that was never used", async ({ makeAgent }) => {
      await makeAgent({
        name: "Unused",
      });

      expect(await lastUsedOf("Unused")).toBeNull();
    });

    test("reports an MCP request routed through the agent", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({
        name: "Gateway-ish",
      });
      await seedMcpCall(agent.id, at("10"));

      expect(await lastUsedOf("Gateway-ish")).toEqual(at("10"));
    });

    /**
     * The reason this signal is not the MCP log alone: an agent driven from
     * chat can answer for months without ever routing a tool call, and used to
     * report itself as never used.
     */
    test("reports an LLM call made on the agent's behalf", async ({
      makeAgent,
    }) => {
      const agent = await makeAgent({
        name: "Chat only",
      });
      await seedInteraction(agent.id, at("11"));

      expect(await lastUsedOf("Chat only")).toEqual(at("11"));
    });

    test("reports the later of the two signals, whichever it is", async ({
      makeAgent,
    }) => {
      const mcpLater = await makeAgent({
        name: "MCP later",
      });
      await seedInteraction(mcpLater.id, at("10"));
      await seedMcpCall(mcpLater.id, at("20"));

      const interactionLater = await makeAgent({
        name: "Interaction later",
      });
      await seedMcpCall(interactionLater.id, at("10"));
      await seedInteraction(interactionLater.id, at("20"));

      expect(await lastUsedOf("MCP later")).toEqual(at("20"));
      expect(await lastUsedOf("Interaction later")).toEqual(at("20"));
    });

    test("takes each agent's newest row, not its last inserted", async ({
      makeAgent,
    }) => {
      const first = await makeAgent({ name: "First" });
      const second = await makeAgent({ name: "Second" });
      const tied = await makeAgent({ name: "Tied" });
      await makeAgent({ name: "Idle" });

      await seedInteraction(first.id, at("05"));
      await seedInteraction(first.id, at("15"));
      await seedInteraction(first.id, at("09"));
      await seedMcpCall(first.id, at("12"));
      await seedMcpCall(first.id, at("03"));
      await seedMcpCall(second.id, at("18"));
      await seedMcpCall(second.id, at("21"));
      await seedMcpCall(second.id, at("02"));
      await seedInteraction(tied.id, at("07"));
      await seedMcpCall(tied.id, at("07"));

      expect(await lastUsedOf("First")).toEqual(at("15"));
      expect(await lastUsedOf("Second")).toEqual(at("21"));
      expect(await lastUsedOf("Tied")).toEqual(at("07"));
      expect(await lastUsedOf("Idle")).toBeNull();
    });

    test("reads the stored value, not the logs", async ({ makeAgent }) => {
      const stamped = await makeAgent({ name: "Stamped, no logs" });
      const logged = await makeAgent({ name: "Logs, no stamp" });
      await AgentUsageModel.recordUse({
        agentId: stamped.id,
        usedAt: at("09"),
      });
      // Log rows alone, as after a retention purge or before a stamp lands,
      // no longer drive the reported value.
      await db.insert(schema.mcpToolCallsTable).values({
        agentId: logged.id,
        mcpServerName: "test-server",
        method: "tools/call",
        createdAt: at("10"),
      });

      expect(await lastUsedOf("Stamped, no logs")).toEqual(at("09"));
      expect(await lastUsedOf("Logs, no stamp")).toBeNull();
      const sorted = await AgentModel.findAllPaginated(
        { limit: 50, offset: 0 },
        { sortBy: "lastUsedAt", sortDirection: "desc" },
      );
      expect(sorted.data[0]?.name).toBe("Stamped, no logs");
    });

    test("sorts by the same value the rows report", async ({ makeAgent }) => {
      const oldest = await makeAgent({
        name: "Oldest",
      });
      const middle = await makeAgent({
        name: "Middle",
      });
      const newest = await makeAgent({
        name: "Newest",
      });
      await makeAgent({ name: "Never" });

      // Each agent's later signal is the one that must order it, so the two
      // kinds are deliberately crossed over here.
      await seedMcpCall(oldest.id, at("01"));
      await seedInteraction(middle.id, at("02"));
      await seedMcpCall(middle.id, at("01"));
      await seedInteraction(newest.id, at("03"));

      const result = await AgentModel.findAllPaginated(
        { limit: 50, offset: 0 },
        { sortBy: "lastUsedAt", sortDirection: "desc" },
      );

      expect(result.data.map((agent) => agent.name)).toEqual([
        "Newest",
        "Middle",
        "Oldest",
        "Never",
      ]);
    });
  });
});
