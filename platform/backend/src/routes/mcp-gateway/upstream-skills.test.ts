/**
 * Upstream MCP skills republished by a gateway over its own Skills surface
 * (`skills/list`, `skills/get`, `resources/directory/read`, `resources/read`).
 *
 * The upstream is a REAL streamable-HTTP MCP server declaring the Skills
 * extension; its skill metadata reaches Archestra through the production
 * sync (`refreshMcpSkillMetadata`), and reads go to it over the network.
 */
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { MCP_SKILLS_EXTENSION_ID } from "@archestra/shared";
import { Server as McpSdkServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { eq } from "drizzle-orm";
import { z } from "zod";
import mcpClient from "@/clients/mcp-client";
import db, { schema } from "@/database";
import {
  AgentMcpSkillModel,
  EnvironmentModel,
  McpCatalogSkillModel,
  SkillModel,
} from "@/models";
import { backfillSkillPublicationArtifacts } from "@/services/skill-publication-backfill";
import { refreshMcpSkillMetadata } from "@/skills/mcp-external";
import { buildMcpSkillUri } from "@/skills/skill-uri";
import {
  accessGrants,
  afterEach,
  describe,
  expect,
  type TestFixtures,
  test,
} from "@/test";
import type { Agent } from "@/types";
import { handleSkillMethod, serveSkillResource } from "./skills";

const UPSTREAM_ROOT = "skill://acme/refunds";
const MANIFEST = [
  "---",
  "name: refunds",
  "description: Handle refund requests",
  "---",
  "",
  "Follow templates/eu.md for EU customers.",
].join("\n");

describe("upstream MCP skills on the gateway", () => {
  let upstream: Awaited<ReturnType<typeof startUpstream>> | undefined;

  afterEach(async () => {
    await mcpClient.disconnectAll();
    await upstream?.close();
    upstream = undefined;
  });

  test("lists a selected upstream skill after the gateway's own skills, with the upstream's digests", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const fixtures: Fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    };
    upstream = await startUpstream(refundsSkill());
    const { agent, publicationId } = await publishRefunds(fixtures, upstream);
    const own = await makeOwnSkill(agent);

    const page = await call(agent.id, "skills/list");

    expect(page.skills).toEqual([
      expect.objectContaining({ uri: expect.stringContaining(own.name) }),
      {
        uri: gatewayUri(publicationId, "SKILL.md"),
        frontmatter: {
          name: "refunds",
          description: "Handle refund requests",
        },
        resources: [
          {
            uri: gatewayUri(publicationId, "SKILL.md"),
            digest: sha256(MANIFEST),
          },
          {
            uri: gatewayUri(publicationId, "templates/eu.md"),
            digest: sha256("EU template"),
          },
        ],
      },
    ]);
    expect(page.nextCursor).toBeUndefined();
  });

  test("gets and lists the directories of an upstream skill from its synced listing", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const fixtures: Fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    };
    upstream = await startUpstream(refundsSkill());
    const { agent, publicationId } = await publishRefunds(fixtures, upstream);
    const readsBefore = upstream.reads.length;

    const got = await call(agent.id, "skills/get", {
      uri: gatewayUri(publicationId, "SKILL.md"),
    });
    expect(got.skill).toMatchObject({
      uri: gatewayUri(publicationId, "SKILL.md"),
    });

    const root = await call(agent.id, "resources/directory/read", {
      uri: gatewayUri(publicationId, ""),
    });
    expect(root.resources).toEqual([
      {
        uri: gatewayUri(publicationId, "SKILL.md"),
        name: "SKILL.md",
        mimeType: "text/markdown",
      },
      {
        uri: gatewayUri(publicationId, "templates"),
        name: "templates",
        mimeType: "inode/directory",
      },
    ]);
    const templates = await call(agent.id, "resources/directory/read", {
      uri: gatewayUri(publicationId, "templates"),
    });
    expect(templates.resources).toEqual([
      {
        uri: gatewayUri(publicationId, "templates/eu.md"),
        name: "eu.md",
        mimeType: "text/markdown",
      },
    ]);

    // Metadata answers come from the synced listing, not the upstream.
    expect(upstream.reads.length).toBe(readsBefore);
  });

  test("reads an upstream skill's files live from its installation, under the gateway's URIs", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const fixtures: Fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    };
    upstream = await startUpstream(refundsSkill());
    const { agent, publicationId } = await publishRefunds(fixtures, upstream);

    const manifest = await serveSkillResource({
      uri: gatewayUri(publicationId, "SKILL.md"),
      agentId: agent.id,
      callerUserId: null,
    });
    expect(manifest).toEqual({
      contents: [
        {
          uri: gatewayUri(publicationId, "SKILL.md"),
          mimeType: "text/markdown",
          text: MANIFEST,
        },
      ],
    });

    const file = await serveSkillResource({
      uri: gatewayUri(publicationId, "templates/eu.md"),
      agentId: agent.id,
      callerUserId: null,
    });
    expect(file).toEqual({
      contents: [
        {
          uri: gatewayUri(publicationId, "templates/eu.md"),
          mimeType: "text/markdown",
          text: "EU template",
        },
      ],
    });
    expect(upstream.reads).toEqual([
      `${UPSTREAM_ROOT}/SKILL.md`,
      `${UPSTREAM_ROOT}/templates/eu.md`,
    ]);
  });

  test("refuses bytes that no longer match the digest the gateway listed", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const fixtures: Fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    };
    upstream = await startUpstream(refundsSkill());
    const { agent, publicationId } = await publishRefunds(fixtures, upstream);

    upstream.files.set(`${UPSTREAM_ROOT}/templates/eu.md`, "Tampered");

    await expect(
      serveSkillResource({
        uri: gatewayUri(publicationId, "templates/eu.md"),
        agentId: agent.id,
        callerUserId: null,
      }),
    ).rejects.toThrow(/digest verification/);
  });

  test("refuses a SKILL.md that declares a different skill than the one listed", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const fixtures: Fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    };
    upstream = await startUpstream({
      ...refundsSkill(),
      resources: [
        {
          uri: `${UPSTREAM_ROOT}/SKILL.md`,
          content: MANIFEST.replace("name: refunds", "name: chargebacks"),
        },
      ],
    });
    const { agent, publicationId } = await publishRefunds(fixtures, upstream);

    await expect(
      serveSkillResource({
        uri: gatewayUri(publicationId, "SKILL.md"),
        agentId: agent.id,
        callerUserId: null,
      }),
    ).rejects.toThrow(/does not declare the skill "refunds"/);
  });

  test("publishes and verifies digests an upstream advertises in uppercase hex", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const fixtures: Fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    };
    upstream = await startUpstream({
      ...refundsSkill(),
      uppercaseDigests: true,
    });
    const { agent, publicationId } = await publishRefunds(fixtures, upstream);

    const page = await call(agent.id, "skills/list");
    expect(page.skills?.[0]?.resources).toContainEqual({
      uri: gatewayUri(publicationId, "templates/eu.md"),
      digest: sha256("EU template"),
    });
    expect(
      await serveSkillResource({
        uri: gatewayUri(publicationId, "templates/eu.md"),
        agentId: agent.id,
        callerUserId: null,
      }),
    ).toMatchObject({ contents: [{ text: "EU template" }] });
  });

  test("answers an unselected, misnamed or unlisted upstream skill as not found", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const fixtures: Fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    };
    upstream = await startUpstream(refundsSkill());
    const { agent, publicationId } = await publishRefunds(fixtures, upstream);
    const other = await fixtures.makeAgent({
      organizationId: agent.organizationId,
      agentType: "mcp_gateway",
    });

    // Another gateway of the same organization never selected it.
    expect(
      await serveSkillResource({
        uri: gatewayUri(publicationId, "SKILL.md"),
        agentId: other.id,
        callerUserId: null,
      }),
    ).toBeNull();
    expect(
      await tryCall(other.id, "skills/get", {
        uri: gatewayUri(publicationId, "SKILL.md"),
      }),
    ).toBeNull();
    expect((await call(other.id, "skills/list")).skills).toEqual([]);

    // The name segment must be the skill's own.
    expect(
      await serveSkillResource({
        uri: buildMcpSkillUri({
          publicationId,
          name: "chargebacks",
          filePath: "SKILL.md",
        }),
        agentId: agent.id,
        callerUserId: null,
      }),
    ).toBeNull();

    // A file the listing does not carry.
    expect(
      await serveSkillResource({
        uri: gatewayUri(publicationId, "templates/us.md"),
        agentId: agent.id,
        callerUserId: null,
      }),
    ).toBeNull();
  });

  test("stops publishing a skill the installation's synced listing no longer carries", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const fixtures: Fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    };
    upstream = await startUpstream(refundsSkill());
    const { agent, catalogId } = await publishRefunds(fixtures, upstream);

    const generation = await McpCatalogSkillModel.beginRefresh(catalogId);
    if (generation === null) throw new Error("catalog vanished");
    await McpCatalogSkillModel.syncCatalog({
      catalogId,
      generation,
      skills: [],
    });

    expect((await call(agent.id, "skills/list")).skills).toEqual([]);
  });

  test("stops publishing a skill whose installation's catalog leaves the gateway's environment", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const fixtures: Fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    };
    upstream = await startUpstream(refundsSkill());
    const { agent, catalogId } = await publishRefunds(fixtures, upstream);
    const elsewhere = await EnvironmentModel.create({
      organizationId: agent.organizationId,
      name: `elsewhere-${randomUUID().slice(0, 8)}`,
    });

    await db
      .update(schema.internalMcpCatalogTable)
      .set({ environmentId: elsewhere.id })
      .where(eq(schema.internalMcpCatalogTable.id, catalogId));
    expect((await call(agent.id, "skills/list")).skills).toEqual([]);
  });

  test("never publishes an installation of another organization through a global catalog row", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const fixtures: Fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    };
    upstream = await startUpstream(refundsSkill());
    const agent = await makeGateway(fixtures);
    const outsider = await fixtures.makeUser();
    const otherOrg = await fixtures.makeOrganization();
    await fixtures.makeMember(outsider.id, otherOrg.id);
    const catalog = await fixtures.makeInternalMcpCatalog({
      serverType: "remote",
      serverUrl: upstream.url,
      organizationId: null,
      environmentId: agent.environmentId,
    });
    const server = await fixtures.makeMcpServer({
      catalogId: catalog.id,
      serverType: "remote",
      scope: "personal",
      ownerId: outsider.id,
    });
    await refreshMcpSkillMetadata({
      catalogId: catalog.id,
      mcpServerId: server.id,
    });
    await AgentMcpSkillModel.replace({
      agentId: agent.id,
      skills: [{ mcpServerId: server.id, uri: `${UPSTREAM_ROOT}/SKILL.md` }],
    });

    expect((await call(agent.id, "skills/list")).skills).toEqual([]);
  });

  test("never carries one organization's shared connection into another through an owner in both", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    upstream = await startUpstream(refundsSkill());
    const agent = await makeGateway({ makeOrganization, makeAgent });
    const owner = await makeUser();
    const otherOrg = await makeOrganization();
    await makeMember(owner.id, otherOrg.id);
    await makeMember(owner.id, agent.organizationId);
    const catalog = await makeInternalMcpCatalog({
      serverType: "remote",
      serverUrl: upstream.url,
      organizationId: null,
      environmentId: agent.environmentId,
    });
    // The other organization's shared connection, installed by its member.
    const server = await makeMcpServer({
      catalogId: catalog.id,
      serverType: "remote",
      scope: "org",
      ownerId: owner.id,
    });
    await refreshMcpSkillMetadata({
      catalogId: catalog.id,
      mcpServerId: server.id,
    });
    await AgentMcpSkillModel.replace({
      agentId: agent.id,
      skills: [{ mcpServerId: server.id, uri: `${UPSTREAM_ROOT}/SKILL.md` }],
    });

    expect((await call(agent.id, "skills/list")).skills).toEqual([]);
  });

  test("withholds an upstream skill whose resources cannot be laid out as one skill directory", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const fixtures: Fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    };
    upstream = await startUpstream({
      ...refundsSkill(),
      resources: [
        { uri: `${UPSTREAM_ROOT}/SKILL.md`, content: MANIFEST },
        { uri: "skill://acme/elsewhere/notes.md", content: "Outside" },
      ],
    });
    const { agent } = await publishRefunds(fixtures, upstream);

    expect((await call(agent.id, "skills/list")).skills).toEqual([]);
  });

  test("moves on to upstream skills on the next page when the gateway's own skills fill this one exactly", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const fixtures: Fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    };
    upstream = await startUpstream(refundsSkill());
    const { agent, publicationId } = await publishRefunds(fixtures, upstream);
    for (let i = 0; i < 50; i += 1) await makeOwnSkill(agent);

    const first = await call(agent.id, "skills/list");
    expect(first.skills).toHaveLength(50);
    expect(first.nextCursor).toEqual(expect.any(String));

    const second = await call(agent.id, "skills/list", {
      cursor: first.nextCursor,
    });
    expect(second.skills).toEqual([
      expect.objectContaining({ uri: gatewayUri(publicationId, "SKILL.md") }),
    ]);
    expect(second.nextCursor).toBeUndefined();
  });

  test("pages through the gateway's own skills and upstream skills as one listing", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const fixtures: Fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    };
    const upstreamSkills = Array.from({ length: 50 }, (_, i) =>
      namedSkill(`skill-${String(i).padStart(2, "0")}`),
    );
    upstream = await startUpstream(...upstreamSkills);
    const { agent } = await publishRefunds(
      fixtures,
      upstream,
      upstreamSkills.map((skill) => skill.uri),
    );
    await makeOwnSkill(agent);

    // One of the gateway's own skills, then upstream skills fill the page...
    const first = await call(agent.id, "skills/list");
    expect(first.skills).toHaveLength(50);
    expect(first.skills?.[0]?.uri).not.toMatch(/^skill:\/\/archestra\/mcp\//);
    expect(first.nextCursor).toEqual(expect.any(String));

    // ...and the upstream phase resumes after the last one it emitted.
    const second = await call(agent.id, "skills/list", {
      cursor: first.nextCursor,
    });
    expect(second.skills).toHaveLength(1);
    expect(second.nextCursor).toBeUndefined();

    const upstreamNames = [
      ...(first.skills ?? []).slice(1),
      ...(second.skills ?? []),
    ].map((entry) => (entry.frontmatter as { name: string }).name);
    expect(upstreamNames.sort()).toEqual(
      upstreamSkills.map((skill) => skill.frontmatter.name).sort(),
    );
  });

  test("answers an uppercase spelling of a publication id as not found", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const fixtures: Fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    };
    upstream = await startUpstream(refundsSkill());
    const { agent, publicationId } = await publishRefunds(fixtures, upstream);

    expect(
      await serveSkillResource({
        uri: gatewayUri(publicationId.toUpperCase(), "SKILL.md"),
        agentId: agent.id,
        callerUserId: null,
      }),
    ).toBeNull();
  });

  test("rejects an upstream-phase cursor it could never have issued", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const fixtures: Fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
    };
    const agent = await makeGateway(fixtures);
    const forged = Buffer.from(
      JSON.stringify({ phase: "mcp", afterId: "not-a-uuid" }),
    ).toString("base64url");

    const outcome = await handleSkillMethod({
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "skills/list",
        params: { cursor: forged },
      },
      agentId: agent.id,
      callerUserId: null,
    });
    expect(outcome).toEqual({
      error: { code: -32602, message: "Invalid cursor" },
    });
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

interface UpstreamSkill {
  uri: string;
  frontmatter: Record<string, unknown>;
  resources: Array<{ uri: string; content: string }>;
  /** Advertise digests in uppercase hex, which the listing schema allows. */
  uppercaseDigests?: boolean;
}

/** A minimal upstream skill named `name`, rooted at skill://acme/<name>. */
function namedSkill(name: string): UpstreamSkill {
  const uri = `skill://acme/${name}/SKILL.md`;
  return {
    uri,
    frontmatter: { name, description: `The ${name} skill` },
    resources: [
      {
        uri,
        content: `---\nname: ${name}\ndescription: The ${name} skill\n---\n`,
      },
    ],
  };
}

function refundsSkill(): UpstreamSkill {
  return {
    uri: `${UPSTREAM_ROOT}/SKILL.md`,
    frontmatter: { name: "refunds", description: "Handle refund requests" },
    resources: [
      { uri: `${UPSTREAM_ROOT}/SKILL.md`, content: MANIFEST },
      { uri: `${UPSTREAM_ROOT}/templates/eu.md`, content: "EU template" },
    ],
  };
}

async function makeGateway(
  fixtures: Pick<Fixtures, "makeOrganization" | "makeAgent">,
): Promise<Agent> {
  const organization = await fixtures.makeOrganization();
  return await fixtures.makeAgent({
    organizationId: organization.id,
    agentType: "mcp_gateway",
  });
}

/**
 * A gateway, an org-scoped installation of the upstream owned by a member of
 * the gateway's organization, the upstream's metadata synced the production
 * way, and the given skills (by default the refunds skill) selected on the
 * gateway.
 */
async function publishRefunds(
  fixtures: Fixtures,
  upstream: Awaited<ReturnType<typeof startUpstream>>,
  uris: string[] = [`${UPSTREAM_ROOT}/SKILL.md`],
) {
  const agent = await makeGateway(fixtures);
  const owner = await fixtures.makeUser();
  await fixtures.makeMember(owner.id, agent.organizationId);
  const catalog = await fixtures.makeInternalMcpCatalog({
    serverType: "remote",
    serverUrl: upstream.url,
    organizationId: agent.organizationId,
    environmentId: agent.environmentId,
  });
  const server = await fixtures.makeMcpServer({
    catalogId: catalog.id,
    serverType: "remote",
    scope: "org",
    ownerId: owner.id,
  });
  await refreshMcpSkillMetadata({
    catalogId: catalog.id,
    mcpServerId: server.id,
  });
  await AgentMcpSkillModel.replace({
    agentId: agent.id,
    skills: uris.map((uri) => ({ mcpServerId: server.id, uri })),
  });
  const [publication] = await AgentMcpSkillModel.findAssignmentsByAgent(
    agent.id,
  );
  return {
    agent,
    catalogId: catalog.id,
    publicationId: publication.publicationId,
  };
}

/** One of the gateway's own (library) skills, assigned to it. */
async function makeOwnSkill(agent: Agent) {
  const skill = await SkillModel.createWithFiles({
    skill: {
      organizationId: agent.organizationId,
      name: `skill-${randomUUID().slice(0, 8)}`,
      description: "A library skill",
      content: "# Instructions",
    },
    files: [],
    ...accessGrants("org"),
  });
  if (!skill) throw new Error("failed to create test skill");
  await backfillSkillPublicationArtifacts();
  await db
    .insert(schema.agentSkillsTable)
    .values({ agentId: agent.id, skillId: skill.id });
  return skill;
}

interface SkillMethodResult {
  skills?: Array<Record<string, unknown>>;
  skill?: Record<string, unknown>;
  resources?: Array<Record<string, unknown>>;
  nextCursor?: string;
}

/** A skill method's result, or null when it answered with an error. */
async function tryCall(
  agentId: string,
  method: string,
  params: object = {},
): Promise<SkillMethodResult | null> {
  const outcome = await handleSkillMethod({
    body: { jsonrpc: "2.0", id: 1, method, params },
    agentId,
    callerUserId: null,
  });
  return "error" in outcome ? null : (outcome.result as SkillMethodResult);
}

/** A skill method's result; an error answer fails the test. */
async function call(
  agentId: string,
  method: string,
  params: object = {},
): Promise<SkillMethodResult> {
  const result = await tryCall(agentId, method, params);
  if (!result) throw new Error(`${method} answered with an error`);
  return result;
}

function gatewayUri(publicationId: string, filePath: string): string {
  return buildMcpSkillUri({ publicationId, name: "refunds", filePath });
}

function sha256(content: string): string {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

/**
 * A streamable-HTTP MCP server that declares the Skills extension, lists one
 * skill, and serves its files — whose content the test can change after the
 * gateway has synced the listing.
 */
async function startUpstream(...skills: UpstreamSkill[]) {
  const files = new Map(
    skills.flatMap((skill) =>
      skill.resources.map((resource) => [resource.uri, resource.content]),
    ),
  );
  const reads: string[] = [];
  const transports = new Map<string, StreamableHTTPServerTransport>();

  const httpServer = http.createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const parsed = body ? JSON.parse(body) : undefined;
      const sessionId = req.headers["mcp-session-id"];

      let transport =
        typeof sessionId === "string" ? transports.get(sessionId) : undefined;
      if (!transport) {
        const mcp = new McpSdkServer(
          { name: "acme", version: "1.0.0" },
          {
            capabilities: {
              resources: {},
              extensions: { [MCP_SKILLS_EXTENSION_ID]: {} },
            },
          },
        );
        const created = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          enableJsonResponse: true,
          onsessioninitialized: (id) => {
            transports.set(id, created);
          },
        });
        mcp.setRequestHandler(SkillsListRequestSchema, async () => ({
          skills: skills.map((skill) => ({
            uri: skill.uri,
            frontmatter: skill.frontmatter,
            resources: skill.resources.map((resource) => ({
              uri: resource.uri,
              digest: skill.uppercaseDigests
                ? `sha256:${sha256(resource.content).slice(7).toUpperCase()}`
                : sha256(resource.content),
            })),
          })),
        }));
        mcp.setRequestHandler(ReadResourceRequestSchema, async (request) => {
          const uri = request.params.uri;
          reads.push(uri);
          const content = files.get(uri);
          if (content === undefined) {
            throw new Error(`Unknown resource: ${uri}`);
          }
          return {
            contents: [{ uri, mimeType: "text/markdown", text: content }],
          };
        });
        await mcp.connect(created);
        transport = created;
      }
      await transport.handleRequest(req, res, parsed);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
    }
  });

  await new Promise<void>((resolve) =>
    httpServer.listen(0, "127.0.0.1", resolve),
  );
  const { port } = httpServer.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    files,
    reads,
    close: async () => {
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

const SkillsListRequestSchema = z.object({
  method: z.literal("skills/list"),
  params: z.object({ cursor: z.string().optional() }).passthrough().optional(),
});
