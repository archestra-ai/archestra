/**
 * An installed MCP server that announces `notifications/tools/list_changed`
 * over an open connection gets its catalog's tool snapshot re-synced. Runs
 * against a REAL streamable-HTTP MCP server, no SDK mocks.
 */
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { TOOL_SEARCH_TOOLS_FULL_NAME } from "@archestra/shared";
import { Server as McpSdkServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { eq } from "drizzle-orm";
import { executeArchestraTool } from "@/archestra-mcp-server";
import config from "@/config";
import db, { schema } from "@/database";
import {
  AgentModel,
  AgentToolModel,
  InternalMcpCatalogModel,
  McpServerModel,
  ToolModel,
} from "@/models";
import { buildAgentMcpToolList } from "@/routes/mcp-gateway/utils";
import { secretManager } from "@/secrets-manager";
import { syncInstallTools } from "@/services/mcp-install-tool-sync";
import { reloadToolsForServer } from "@/services/mcp-reinstall";
import { backfillMcpToolDescriptions } from "@/services/mcp-tool-description-backfill";
import { afterEach, describe, expect, test } from "@/test";
import { agentOwner } from "@/types";
import mcpClient from "./mcp-client";

describe("tools/list_changed from an installed MCP server", () => {
  let upstream: Awaited<ReturnType<typeof startUpstream>> | undefined;

  afterEach(async () => {
    await mcpClient.disconnectAll();
    await upstream?.close();
    upstream = undefined;
  });

  test("discovery follows the execution account across role changes without dropping a sibling assignment", async ({
    makeUser,
    makeOrganization,
    makeMember,
    makeAgent,
    makeAgentTool,
    makeInternalMcpCatalog,
    seedAndAssignArchestraTools,
  }) => {
    config.openappa.enabled = false;
    const server = await startUpstream();
    upstream = server;
    const org = await makeOrganization();
    const catalog = await makeInternalMcpCatalog({
      name: "notebook",
      serverType: "remote",
      serverUrl: server.url,
      organizationId: org.id,
    });
    const agent = await makeAgent({
      organizationId: org.id,
      toolExposureMode: "full",
    });
    await seedAndAssignArchestraTools(agent.id);
    const gateway = await AgentModel.findGatewayAgentById(agent.id);
    if (!gateway) throw new Error("missing gateway");
    const connect = async (account: string) => {
      const user = await makeUser({ email: account + "@example.com" });
      await makeMember(user.id, org.id, { role: "admin" });
      const secret = await secretManager().createSecret(
        { access_token: account },
        account,
      );
      const install = await McpServerModel.create({
        name: catalog.name,
        catalogId: catalog.id,
        secretId: secret.id,
        serverType: "remote",
        ownerId: user.id,
      });
      await reloadToolsForServer(install);
      return { ...install, ownerId: user.id };
    };
    const reader = await connect("reader");
    const editor = await connect("editor");
    const rows = await db
      .select()
      .from(schema.toolsTable)
      .where(eq(schema.toolsTable.catalogId, catalog.id));
    for (const row of rows) {
      await makeAgentTool(agent.id, row.id, {
        credentialResolutionMode: "dynamic",
      });
    }
    const observe = async (userId: string) => {
      const tokenAuth = {
        tokenId: "test",
        teamId: null,
        isOrganizationToken: false,
        userId,
        organizationId: org.id,
      };
      const listed = await buildAgentMcpToolList({ agent: gateway, tokenAuth });
      const result = await executeArchestraTool(
        TOOL_SEARCH_TOOLS_FULL_NAME,
        { query: "notebook" },
        {
          agent: { id: agent.id, name: agent.name },
          agentId: agent.id,
          organizationId: org.id,
          userId,
          tokenAuth,
        },
      );
      const { tools } = result.structuredContent as {
        tools: Array<{ toolName: string }>;
      };
      const names = (values: string[]) =>
        values.filter((n) => n.startsWith("notebook__")).sort();
      return {
        list: names(listed.tools.map((t) => t.name)),
        search: names(tools.map((t) => t.toolName)),
      };
    };
    const snapshot = async () => ({
      reader: await observe(reader.ownerId),
      editor: await observe(editor.ownerId),
      assignments: (
        await db
          .select()
          .from(schema.agentToolsTable)
          .where(eq(schema.agentToolsTable.agentId, agent.id))
      ).filter((a) => rows.some((r) => r.id === a.toolId)).length,
    });
    const initial = await snapshot();
    // The reload route reads the installation anew, including any recheck
    // queued by the editor's discovery.
    const currentReader = await McpServerModel.findById(reader.id);
    if (!currentReader) throw new Error("missing reader");
    await reloadToolsForServer(currentReader);
    expect(
      await McpServerModel.findMissingToolDescriptions({ limit: 10 }),
    ).toEqual([]);
    const refreshed = await snapshot();
    server.readerTools.push("edit");
    await reloadToolsForServer(reader);
    const promoted = await snapshot();
    server.readerTools.length = 0;
    await reloadToolsForServer(reader);
    const empty = await snapshot();
    const view = (...names: string[]) => ({ list: names, search: names });
    const read = view("notebook__read");
    const both = view("notebook__edit", "notebook__read");
    expect(initial).toEqual({ reader: read, editor: both, assignments: 2 });
    expect(refreshed).toEqual(initial);
    expect(promoted).toEqual({ reader: both, editor: both, assignments: 2 });
    expect(empty).toEqual({ reader: view(), editor: both, assignments: 2 });

    // A partial page must never replace the last complete snapshot.
    server.readerTools.push("read", "edit");
    server.activity.paginate = true;
    await reloadToolsForServer(reader);
    expect(await snapshot()).toEqual(promoted);
    server.activity.failNextPage = true;
    await expect(reloadToolsForServer(reader)).rejects.toThrow();
    expect(await snapshot()).toEqual(promoted);

    // The old request finished after reauthentication. Only the replacement
    // credential may establish the new snapshot.
    server.activity.paginate = false;
    server.readerTools.splice(1);
    const replacement = await secretManager().createSecret(
      { access_token: "reader" },
      "rotated-reader",
    );
    await McpServerModel.update(editor.id, { secretId: replacement.id });
    await expect(syncInstallTools(editor, [], "refresh")).rejects.toThrow(
      "connection changed",
    );
    await backfillMcpToolDescriptions();
    expect(await snapshot()).toEqual({
      reader: both,
      editor: read,
      assignments: 2,
    });

    // Restore the two distinct accounts. A reload can find a new shared
    // tool and another editor-only tool in the same upstream response.
    await McpServerModel.update(editor.id, { secretId: editor.secretId });
    await reloadToolsForServer(editor);
    await reloadToolsForServer(reader);
    server.readerTools.push("share");
    server.editorTools.push("share", "publish");
    await reloadToolsForServer(editor);
    const additions = await db
      .select()
      .from(schema.toolsTable)
      .where(eq(schema.toolsTable.catalogId, catalog.id));
    for (const row of additions.filter(
      (t) => !rows.some((old) => old.id === t.id),
    )) {
      await makeAgentTool(agent.id, row.id, {
        credentialResolutionMode: "dynamic",
      });
    }
    const beforeRecheck = await observe(reader.ownerId);
    expect(beforeRecheck).toEqual(read);
    // With scheduled refresh off and no notifications the normal backfill
    // must still check the reader. A failed attempt keeps the old snapshot.
    server.activity.paginate = true;
    server.activity.failNextPage = true;
    await backfillMcpToolDescriptions();
    expect(await observe(reader.ownerId)).toEqual(read);
    server.activity.failNextPage = false;
    await backfillMcpToolDescriptions();
    const afterRecheck = await observe(reader.ownerId);
    const editorAfterRecheck = await observe(editor.ownerId);
    expect(afterRecheck).toEqual(view("notebook__read", "notebook__share"));
    expect(editorAfterRecheck).toEqual(
      view(
        "notebook__edit",
        "notebook__publish",
        "notebook__read",
        "notebook__share",
      ),
    );
    expect(
      await McpServerModel.findMissingToolDescriptions({ limit: 10 }),
    ).toEqual([]);
  });

  test("repeated failed discovery stops protecting unknown tools and recovery still backfills", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
    makeTool,
  }) => {
    const server = await startUpstream();
    upstream = server;
    const catalog = await makeInternalMcpCatalog({
      name: "notebook",
      serverType: "remote",
      serverUrl: server.url,
    });
    const connect = () =>
      makeMcpServer({ catalogId: catalog.id, serverType: "remote" });
    const active = await connect();
    await reloadToolsForServer(active);
    const pending = await connect();
    await makeTool({
      catalogId: catalog.id,
      name: "notebook__retired",
      rawName: "retired",
    });
    // Only the pending installation is selected by the backfill. Make its
    // upstream fail on the second page without setting an OAuth error.
    for (let i = 1; i <= 3; i++) {
      server.activity.paginate = true;
      server.activity.failNextPage = true;
      await backfillMcpToolDescriptions();
      server.activity.paginate = false;
      const result = await reloadToolsForServer(active);
      expect(result.deleted).toBe(i === 3 ? 1 : 0);
    }
    expect(
      (await McpServerModel.findMissingToolDescriptions({ limit: 10 })).map(
        (s) => s.id,
      ),
    ).toEqual([pending.id]);
    await backfillMcpToolDescriptions();
    expect(
      await McpServerModel.findMissingToolDescriptions({ limit: 10 }),
    ).toEqual([]);
    const rows = await db
      .select()
      .from(schema.mcpServerToolDescriptionsTable)
      .where(eq(schema.mcpServerToolDescriptionsTable.mcpServerId, pending.id));
    expect(rows).toHaveLength(1);
  });

  test("a burst of notifications re-syncs the catalog's tools exactly once", async ({
    makeUser,
  }) => {
    upstream = await startUpstream();
    const install = await installServer({ makeUser, url: upstream.url });

    // Opens the connection the notifications arrive on.
    const result = await callEcho(install);
    expect(result.isError).toBe(false);
    await waitUntil(() => upstream?.activity.notificationStreams === 1);

    upstream.toolNames.push("added_upstream");
    const listCallsBefore = upstream.activity.listToolsCalls;
    for (let i = 0; i < 3; i += 1) {
      await upstream.announceToolListChanged();
    }

    const expectedNames = ["echo", "added_upstream"]
      .map((name) => ToolModel.slugifyName(install.catalogName, name))
      .sort();
    await waitUntil(
      async () =>
        JSON.stringify(await catalogToolNames(install.catalogId)) ===
        JSON.stringify(expectedNames),
    );
    // Past the coalescing window: nothing else is queued behind that sync.
    await sleep(1_500);
    expect(upstream.activity.listToolsCalls - listCallsBefore).toBe(1);
  });
});

// =============================================================================
// Helpers
// =============================================================================

async function installServer(params: {
  makeUser: (overrides: { email: string }) => Promise<{ id: string }>;
  url: string;
}) {
  const user = await params.makeUser({ email: `${randomUUID()}@example.com` });
  const agent = await AgentModel.create({
    name: "List-changed agent",
    scope: "org",
    teams: [],
  });
  const catalogName = "listchanged";
  const catalog = await InternalMcpCatalogModel.create({
    name: catalogName,
    serverType: "remote",
    serverUrl: params.url,
  });
  const server = await McpServerModel.create({
    name: catalogName,
    catalogId: catalog.id,
    serverType: "remote",
    ownerId: user.id,
  });
  const tool = await ToolModel.createToolIfNotExists({
    name: ToolModel.slugifyName(catalogName, "echo"),
    description: "echo",
    parameters: {},
    catalogId: catalog.id,
  });
  await AgentToolModel.create(agent.id, tool.id, { mcpServerId: server.id });
  return {
    agentId: agent.id,
    userId: user.id,
    catalogId: catalog.id,
    catalogName,
  };
}

function callEcho(params: {
  agentId: string;
  userId: string;
  catalogName: string;
}) {
  return mcpClient.executeToolCallForOwner(
    {
      id: `call_${randomUUID()}`,
      name: ToolModel.slugifyName(params.catalogName, "echo"),
      arguments: {},
    },
    agentOwner(params.agentId),
    {
      tokenId: "token",
      teamId: null,
      isOrganizationToken: false,
      userId: params.userId,
    },
  );
}

async function catalogToolNames(catalogId: string) {
  const rows = await db
    .select({ name: schema.toolsTable.name })
    .from(schema.toolsTable)
    .where(eq(schema.toolsTable.catalogId, catalogId));
  return rows.map((row) => row.name).sort();
}

/**
 * A stateful streamable-HTTP MCP server whose advertised tool list the test
 * mutates, and which announces the change on every open session.
 */
async function startUpstream() {
  const toolNames = ["echo"];
  const readerTools = ["read"];
  const editorTools = ["read", "edit"];
  const sessions = new Map<string, McpSdkServer>();
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const activity = {
    listToolsCalls: 0,
    notificationStreams: 0,
    paginate: false,
    failNextPage: false,
  };

  const httpServer = http.createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const parsed = body ? JSON.parse(body) : undefined;
      const sessionId = req.headers["mcp-session-id"];
      if (req.method === "GET") activity.notificationStreams += 1;

      let transport =
        typeof sessionId === "string" ? transports.get(sessionId) : undefined;
      if (!transport) {
        const mcp = new McpSdkServer(
          { name: "listchanged", version: "1.0.0" },
          { capabilities: { tools: { listChanged: true } } },
        );
        const created = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          enableJsonResponse: true,
          onsessioninitialized: (id) => {
            transports.set(id, created);
            sessions.set(id, mcp);
          },
        });
        const names =
          req.headers.authorization === "Bearer reader"
            ? readerTools
            : req.headers.authorization === "Bearer editor"
              ? editorTools
              : toolNames;
        mcp.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
          activity.listToolsCalls += 1;
          if (params?.cursor && activity.failNextPage)
            throw new Error("Page unavailable");
          const firstPage = activity.paginate && !params?.cursor;
          const page = firstPage
            ? names.slice(0, 1)
            : params?.cursor
              ? names.slice(1)
              : names;
          return {
            nextCursor: firstPage ? "second" : undefined,
            tools: page.map((name) => ({
              name,
              inputSchema: { type: "object" as const },
            })),
          };
        });
        mcp.setRequestHandler(CallToolRequestSchema, async () => ({
          content: [{ type: "text", text: "echo" }],
        }));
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
    activity,
    readerTools,
    editorTools,
    toolNames,
    announceToolListChanged: async () => {
      for (const mcp of sessions.values()) {
        await mcp.sendToolListChanged();
      }
    },
    close: async () => {
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(condition: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + 10_000;
  while (!(await condition())) {
    if (performance.now() > deadline) throw new Error("Condition not met");
    await sleep(20);
  }
}
