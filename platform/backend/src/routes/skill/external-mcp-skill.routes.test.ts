import { createHash } from "node:crypto";
import { MCP_SKILLS_EXTENSION_ID } from "@archestra/shared";
import { vi } from "vitest";
import mcpClient from "@/clients/mcp-client";
import {
  EnvironmentModel,
  ExternalMcpSkillUsageEventModel,
  McpCatalogSkillModel,
  McpServerModel,
} from "@/models";
import { afterEach, describe, expect, test } from "@/test";
import { useRouteTestApp } from "@/test/route-test-app";
import { drainBackgroundWork } from "@/utils/background-work";
import externalMcpSkillRoutes from "./external-mcp-skill.routes";

describe("external MCP Skill routes", () => {
  const ctx = useRouteTestApp(externalMcpSkillRoutes);
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("lists only skills backed by an installation visible to the caller", async ({
    makeInternalMcpCatalog,
    makeMember,
    makeMcpServer,
    makeAgent,
    makeTool,
    makeAgentTool,
  }) => {
    await makeMember(ctx.user.id, ctx.organizationId);
    await makeMember(ctx.user.id, ctx.organizationId);
    const catalog = await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      authorId: ctx.user.id,
      icon: "🛰️",
    });
    const server = await makeMcpServer({
      catalogId: catalog.id,
      serverType: "remote",
      scope: "org",
      ownerId: ctx.user.id,
    });
    const agent = await makeAgent({ organizationId: ctx.organizationId });
    const tool = await makeTool({ catalogId: catalog.id });
    await makeAgentTool(agent.id, tool.id, { mcpServerId: server.id });
    const fullServers = await McpServerModel.findAll(
      ctx.user.id,
      false,
      ctx.organizationId,
      undefined,
      undefined,
      { includeAssignedAgents: true },
    );
    expect(
      fullServers.find((row) => row.id === server.id)?.assignedAgents,
    ).toEqual([expect.objectContaining({ id: agent.id })]);
    await McpCatalogSkillModel.syncCatalog({
      catalogId: catalog.id,
      generation: (await McpCatalogSkillModel.beginRefresh(catalog.id)) ?? 0,
      skills: [metadata()],
    });
    ExternalMcpSkillUsageEventModel.recordUsage({
      mcpServerId: server.id,
      uri: metadata().uri,
      userId: ctx.user.id,
    });
    ExternalMcpSkillUsageEventModel.recordUsage({
      mcpServerId: server.id,
      uri: metadata().uri,
      userId: null,
    });
    await drainBackgroundWork();

    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/skills/external",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([
      expect.objectContaining({
        source: "external_mcp",
        mcpServerId: server.id,
        catalogId: catalog.id,
        serverName: server.name,
        scope: server.scope,
        name: "release",
        icon: "🛰️",
        usageCount: 2,
        usageUserCount: 1,
        lastUsedAt: expect.any(String),
      }),
    ]);

    const statisticsQuery = new URLSearchParams({
      mcpServerId: server.id,
      uri: metadata().uri,
    });
    const statisticsResponse = await ctx.app.inject({
      method: "GET",
      url: `/api/skills/external/usage-statistics?${statisticsQuery.toString()}`,
    });
    expect(statisticsResponse.statusCode).toBe(200);
    const statistics = statisticsResponse.json();
    expect(statistics.users).toEqual(
      expect.arrayContaining([
        {
          userId: ctx.user.id,
          name: ctx.user.name,
          kind: "user",
          total: 1,
        },
        { userId: null, name: null, kind: "unattributed", total: 1 },
      ]),
    );
    expect(
      statistics.daily.reduce(
        (sum: number, bucket: { count: number }) => sum + bucket.count,
        0,
      ),
    ).toBe(2);
  });

  test("narrows to the Default environment when asked for `default`", async ({
    makeInternalMcpCatalog,
    makeMember,
    makeMcpServer,
  }) => {
    await makeMember(ctx.user.id, ctx.organizationId);
    const elsewhere = await EnvironmentModel.create({
      organizationId: ctx.organizationId,
      name: `elsewhere-${crypto.randomUUID().slice(0, 8)}`,
    });
    const servers = [];
    for (const environmentId of [null, elsewhere.id]) {
      const catalog = await makeInternalMcpCatalog({
        organizationId: ctx.organizationId,
        environmentId,
      });
      servers.push(
        await makeMcpServer({
          catalogId: catalog.id,
          serverType: "remote",
          scope: "org",
          ownerId: ctx.user.id,
        }),
      );
      await McpCatalogSkillModel.syncCatalog({
        catalogId: catalog.id,
        generation: (await McpCatalogSkillModel.beginRefresh(catalog.id)) ?? 0,
        skills: [metadata()],
      });
    }

    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/skills/external?environmentId=default",
    });

    expect(response.statusCode).toBe(200);
    expect(
      response
        .json()
        .map((skill: { mcpServerId: string }) => skill.mcpServerId),
    ).toEqual([servers[0].id]);
  });

  test("usage statistics do not expose an inaccessible installation", async ({
    makeInternalMcpCatalog,
    makeMember,
    makeMcpServer,
    makeOrganization,
    makeUser,
  }) => {
    const otherOrganization = await makeOrganization();
    const otherUser = await makeUser({ email: "external-usage@test.com" });
    await makeMember(ctx.user.id, ctx.organizationId);
    await makeMember(otherUser.id, otherOrganization.id);
    await makeMember(otherUser.id, ctx.organizationId);
    const catalog = await makeInternalMcpCatalog({
      organizationId: null,
    });
    const server = await makeMcpServer({
      catalogId: catalog.id,
      serverType: "remote",
      scope: "org",
      ownerId: otherUser.id,
    });
    await McpCatalogSkillModel.syncCatalog({
      catalogId: catalog.id,
      generation: (await McpCatalogSkillModel.beginRefresh(catalog.id)) ?? 0,
      skills: [metadata()],
    });

    const query = new URLSearchParams({
      mcpServerId: server.id,
      uri: metadata().uri,
    });
    const response = await ctx.app.inject({
      method: "GET",
      url: `/api/skills/external/usage-statistics?${query.toString()}`,
    });

    expect(response.statusCode).toBe(404);
  });

  test("detail reads the current source bytes rather than stored content", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      authorId: ctx.user.id,
    });
    const server = await makeMcpServer({
      catalogId: catalog.id,
      serverType: "remote",
      scope: "org",
    });
    await McpCatalogSkillModel.syncCatalog({
      catalogId: catalog.id,
      generation: (await McpCatalogSkillModel.beginRefresh(catalog.id)) ?? 0,
      skills: [metadata()],
    });
    const [stored] = await McpCatalogSkillModel.findByCatalogIds([catalog.id]);
    const manifest =
      "---\nname: release\ndescription: Current.\n---\n# current source";
    const digest = `sha256:${createHash("sha256").update(manifest).digest("hex")}`;
    vi.spyOn(mcpClient, "withSkillsSession").mockImplementation(
      async ({ run }) =>
        run(
          {
            request: vi.fn(async () => ({
              skill: {
                uri: "skill://example/release/SKILL.md",
                frontmatter: { name: "release", description: "Current." },
                resources: [
                  { uri: "skill://example/release/SKILL.md", digest },
                ],
              },
            })),
            readResource: vi.fn(async () => ({
              contents: [
                {
                  uri: "skill://example/release/SKILL.md",
                  text: manifest,
                },
              ],
            })),
          } as never,
          {
            serverExtensions: () => ({ [MCP_SKILLS_EXTENSION_ID]: {} }),
          },
        ),
    );

    ExternalMcpSkillUsageEventModel.recordUsage({
      mcpServerId: server.id,
      uri: stored.uri,
      userId: ctx.user.id,
    });
    ExternalMcpSkillUsageEventModel.recordUsage({
      mcpServerId: server.id,
      uri: stored.uri,
      userId: null,
    });
    await drainBackgroundWork();

    const response = await ctx.app.inject({
      method: "GET",
      url: `/api/skills/external/${stored.id}?mcpServerId=${server.id}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      content: "# current source",
      description: "Current.",
      // The detail keeps the matched skill's usage summary.
      usageCount: 2,
      usageUserCount: 1,
      lastUsedAt: expect.any(String),
    });
  });
});

function metadata() {
  return {
    uri: "skill://example/release/SKILL.md",
    name: "release",
    description: "Listed.",
    frontmatter: { name: "release", description: "Listed." },
    resources: [
      {
        uri: "skill://example/release/SKILL.md",
        digest: "sha256:listed",
      },
    ],
  };
}
