/**
 * Selecting upstream MCP skills for a gateway to republish
 * (`mcpSkills` on the gateway's skill assignments): who may add one, what an
 * added selection must name, and how stored selections round-trip.
 */
import { ADMIN_ROLE_NAME } from "@archestra/shared";
import { AgentMcpSkillModel, McpCatalogSkillModel } from "@/models";
import { agentSkillAssignmentService } from "@/services/agent-skill-assignment";
import { describe, expect, type TestFixtures, test } from "@/test";
import type { Agent, McpSkillMetadataInput } from "@/types";

const REFUNDS_URI = "skill://acme/refunds/SKILL.md";

describe("upstream MCP skill selection on a gateway", () => {
  test("publishes a selection an installation admin adds, and reports it as served", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const { agent, admin, server } = await setUp({
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    });

    const result = await save(agent, admin.id, [
      { mcpServerId: server.id, uri: REFUNDS_URI },
    ]);

    expect(result.mcpSkills).toEqual([
      {
        mcpServerId: server.id,
        uri: REFUNDS_URI,
        name: "refunds",
        description: "Handle refund requests",
        serverName: server.name,
        catalogId: server.catalogId,
        scope: "org",
        published: true,
      },
    ]);
  });

  test("leaves the selection alone when the field is omitted, and keeps a kept skill's gateway address", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const { agent, admin, server } = await setUp({
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    });
    await save(agent, admin.id, [{ mcpServerId: server.id, uri: REFUNDS_URI }]);
    const [before] = await AgentMcpSkillModel.findAssignmentsByAgent(agent.id);

    const omitted = await agentSkillAssignmentService.replaceAssignments({
      agentId: agent.id,
      organizationId: agent.organizationId,
      userId: admin.id,
      assignments: { accessAllSkills: false, skillIds: [] },
    });
    expect(omitted.mcpSkills).toHaveLength(1);

    await save(agent, admin.id, [{ mcpServerId: server.id, uri: REFUNDS_URI }]);
    const [after] = await AgentMcpSkillModel.findAssignmentsByAgent(agent.id);
    // The row id is the publication id in the skill's gateway URI.
    expect(after.publicationId).toBe(before.publicationId);

    const cleared = await save(agent, admin.id, []);
    expect(cleared.mcpSkills).toEqual([]);
  });

  test("answers a skill the listing lacks, or another organization's installation, as not found", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    };
    const { agent, admin, server } = await setUp(fixtures);
    const foreign = await setUp(fixtures);

    await expect(
      save(agent, admin.id, [
        { mcpServerId: server.id, uri: "skill://acme/chargebacks/SKILL.md" },
      ]),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      save(agent, admin.id, [
        { mcpServerId: foreign.server.id, uri: REFUNDS_URI },
      ]),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  test("lets only those who may manage an installation publish its skills", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const { agent, server, catalogId } = await setUp({
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    });
    const member = await makeUser();
    await makeMember(member.id, agent.organizationId);
    const otherMember = await makeUser();
    await makeMember(otherMember.id, agent.organizationId);
    const personal = await makeMcpServer({
      catalogId,
      serverType: "remote",
      scope: "personal",
      ownerId: member.id,
    });

    // A plain member manages neither an organization-wide connection...
    await expect(
      save(agent, member.id, [{ mcpServerId: server.id, uri: REFUNDS_URI }]),
    ).rejects.toMatchObject({ statusCode: 403 });
    // ...nor someone else's personal one...
    await expect(
      save(agent, otherMember.id, [
        { mcpServerId: personal.id, uri: REFUNDS_URI },
      ]),
    ).rejects.toMatchObject({ statusCode: 403 });
    // ...but owns their own.
    const result = await save(agent, member.id, [
      { mcpServerId: personal.id, uri: REFUNDS_URI },
    ]);
    expect(result.mcpSkills).toMatchObject([
      { mcpServerId: personal.id, published: true },
    ]);
  });

  test("rejects a skill whose listing cannot be republished faithfully", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const { agent, admin, server, catalogId } = await setUp({
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    });
    await list(catalogId, [
      refunds({
        name: "Refunds Skill",
        frontmatter: { name: "Refunds Skill" },
      }),
    ]);

    await expect(
      save(agent, admin.id, [{ mcpServerId: server.id, uri: REFUNDS_URI }]),
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  test("keeps a stored selection the upstream stopped listing, unserved but still saveable", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const { agent, admin, server, catalogId } = await setUp({
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    });
    await save(agent, admin.id, [{ mcpServerId: server.id, uri: REFUNDS_URI }]);
    await list(catalogId, []);

    const resaved = await save(agent, admin.id, [
      { mcpServerId: server.id, uri: REFUNDS_URI },
    ]);
    expect(resaved.mcpSkills).toEqual([
      expect.objectContaining({
        uri: REFUNDS_URI,
        name: null,
        description: null,
        published: false,
      }),
    ]);
  });
});

// =============================================================================
// Helpers
// =============================================================================

type Fixtures = Pick<
  TestFixtures,
  | "makeOrganization"
  | "makeUser"
  | "makeMember"
  | "makeAgent"
  | "makeInternalMcpCatalog"
  | "makeMcpServer"
>;

/**
 * A gateway, an organization admin, and an org-scoped installation whose
 * synced listing carries the refunds skill.
 */
async function setUp(fixtures: Fixtures) {
  const organization = await fixtures.makeOrganization();
  const agent = await fixtures.makeAgent({
    organizationId: organization.id,
    agentType: "mcp_gateway",
  });
  const admin = await fixtures.makeUser();
  await fixtures.makeMember(admin.id, organization.id, {
    role: ADMIN_ROLE_NAME,
  });
  const catalog = await fixtures.makeInternalMcpCatalog({
    serverType: "remote",
    serverUrl: "http://127.0.0.1:9/mcp",
    organizationId: organization.id,
    environmentId: agent.environmentId,
  });
  const server = await fixtures.makeMcpServer({
    catalogId: catalog.id,
    serverType: "remote",
    scope: "org",
    ownerId: admin.id,
  });
  await list(catalog.id, [refunds()]);
  return { agent, admin, server, catalogId: catalog.id };
}

function refunds(
  overrides: Partial<McpSkillMetadataInput> = {},
): McpSkillMetadataInput {
  return {
    uri: REFUNDS_URI,
    name: "refunds",
    description: "Handle refund requests",
    frontmatter: { name: "refunds", description: "Handle refund requests" },
    resources: [
      {
        uri: REFUNDS_URI,
        digest: `sha256:${"0".repeat(64)}`,
      },
    ],
    ...overrides,
  };
}

/** Replace the catalog's synced skill listing, as a metadata refresh does. */
async function list(catalogId: string, skills: McpSkillMetadataInput[]) {
  const generation = await McpCatalogSkillModel.beginRefresh(catalogId);
  if (generation === null) throw new Error("catalog vanished");
  await McpCatalogSkillModel.syncCatalog({ catalogId, generation, skills });
}

function save(
  agent: Agent,
  userId: string,
  mcpSkills: Array<{ mcpServerId: string; uri: string }>,
) {
  return agentSkillAssignmentService.replaceAssignments({
    agentId: agent.id,
    organizationId: agent.organizationId,
    userId,
    assignments: { accessAllSkills: false, skillIds: [], mcpSkills },
  });
}
