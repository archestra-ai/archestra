import type { IncomingMessage, ServerResponse } from "node:http";
import { RouteId } from "@archestra/shared";
import type { McpServer as McpServerInstance } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import QuickLRU from "quick-lru";
import { z } from "zod";
import { isMcpInstallationAdmin } from "@/auth/mcp-catalog-permissions";
import type { GatedCaller } from "@/auth/permission-gated";
import { McpServerModel, ToolModel } from "@/models";
import { ResourcePermissions } from "@/services/resource-permissions";
import { ApiError, type McpServer, UuidIdSchema } from "@/types";
import {
  createStatelessTransport,
  ensureRequestSocketDestroySoon,
} from "./mcp-gateway/utils";
import { createServerScopedServer } from "./mcp-server-gateway.utils";

/**
 * Server-scoped MCP proxy: `POST /api/mcp/server/:mcpServerId`. Serves an
 * installed external server's MCP App runtime (its `ui://` resource + tool
 * calls) from the Apps page, with no agent context. `mcpServerId` is bound from
 * the route. Tool calls require use of both the connection and the Registry
 * entry and run with the installation's credentials.
 */
const mcpServerProxyRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.addHook("onClose", () => {
    serverAccessCache.clear();
  });

  fastify.post(
    "/api/mcp/server/:mcpServerId",
    {
      schema: {
        operationId: RouteId.McpServerProxyPost,
        tags: ["MCP App Runtime"],
        description:
          "Handle MCP App JSON-RPC requests for an installed MCP server. The caller must have access to the server.",
        params: z.object({ mcpServerId: UuidIdSchema }),
        body: z.record(z.string(), z.unknown()),
      },
    },
    async (request, reply) => {
      const { mcpServerId } = request.params as { mcpServerId: string };
      const body = request.body as Record<string, unknown>;
      const userId = request.user.id;
      const { organizationId } = request;
      const isToolCall = body.method === "tools/call";

      // Tool calls resolve the current connection and its Registry entry on
      // every request. Other methods can reuse the visibility lookup.
      const cacheKey = `${mcpServerId}:${userId}:${organizationId}`;
      let server = isToolCall ? undefined : serverAccessCache.get(cacheKey);
      if (!server) {
        const isMcpServerAdmin = await isMcpInstallationAdmin({
          userId: userId,
          organizationId: organizationId,
        });
        // An app in an environment the server is shared with runs against the
        // install's copy there (see resolveUiAppInstallIdForCaller). That copy
        // is reached on the install's terms: its access, Registry entry and
        // tools.
        const [target] = await McpServerModel.findByIdsBasic([mcpServerId]);
        server =
          (await McpServerModel.findById(
            target?.replicaOfId ?? mcpServerId,
            userId,
            isMcpServerAdmin,
          )) ?? undefined;
        if (server && !isToolCall) serverAccessCache.set(cacheKey, server);
      }
      if (!server || !server.catalogId) {
        throw new ApiError(
          403,
          "You don't have access to this MCP server, or it doesn't exist.",
        );
      }
      // A desktop MCP server runs on its owner's computer: an installation
      // admin who can see another user's installation does not run it there.
      if (server.serverType === "desktop_mcp" && server.ownerId !== userId) {
        throw new ApiError(
          403,
          "This MCP server runs on another user's computer. Install it to use it on yours.",
        );
      }
      const { catalogId } = server;

      if (isToolCall) {
        if (!(await McpServerModel.userCanUseCredential(userId, server.id))) {
          throw new ApiError(
            403,
            "You don't have access to use this connection.",
          );
        }
        await ResourcePermissions.requireMcpCatalogUse({
          organizationId,
          userId,
          catalogId,
        });
        // Model-only and unknown tools cannot be called from MCP Apps.
        const denied = await rejectDisallowedToolCall(catalogId, body, reply, {
          kind: "caller",
          userId,
          organizationId,
        });
        if (denied) return denied;
      }

      let hijacked = false;
      let mcp: McpServerInstance | undefined;
      try {
        ({ server: mcp } = createServerScopedServer({
          mcpServerId,
          installId: server.id,
          catalogId,
          caller: { kind: "caller", userId, organizationId },
        }));
        const transport = createStatelessTransport(mcpServerId);
        await mcp.connect(transport);

        reply.hijack();
        hijacked = true;

        ensureRequestSocketDestroySoon(request.raw);
        await transport.handleRequest(
          request.raw as IncomingMessage,
          reply.raw as ServerResponse,
          body,
        );
      } catch (error) {
        fastify.log.error(
          { error, mcpServerId },
          "MCP server proxy: error handling request",
        );
        if (!hijacked) {
          throw new ApiError(500, "Internal server error");
        }
        if (!reply.raw.writableEnded) {
          if (!reply.raw.headersSent) {
            reply.raw.writeHead(500, { "Content-Type": "application/json" });
          }
          reply.raw.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: { code: -32603, message: "Internal server error" },
              id: null,
            }),
          );
        }
      }
    },
  );
};

/** Minimal reply surface the JSON-RPC gate needs — set the HTTP status to 200. */
interface StatusReply {
  status: (code: number) => unknown;
}

function jsonRpcError(
  reply: StatusReply,
  id: unknown,
  code: number,
  message: string,
) {
  reply.status(200);
  return { jsonrpc: "2.0", error: { code, message }, id: id ?? null };
}

/**
 * Fail-closed gate for a server-scoped tools/call: reject an unknown tool, and
 * reject a tool whose `_meta.ui.visibility` excludes "app" (model-only). Returns
 * a JSON-RPC error body to short-circuit, or null to allow.
 */
async function rejectDisallowedToolCall(
  catalogId: string,
  body: Record<string, unknown>,
  reply: StatusReply,
  caller: GatedCaller,
): Promise<object | null> {
  const callParams =
    body.params && typeof body.params === "object"
      ? (body.params as { name?: unknown; arguments?: unknown })
      : undefined;
  const toolName =
    typeof callParams?.name === "string" ? callParams.name : undefined;
  if (!toolName) {
    return jsonRpcError(
      reply,
      body.id,
      -32602,
      "Invalid params: tools/call requires a string 'name' parameter",
    );
  }
  const tools = await ToolModel.findByCatalogIdWithMeta(catalogId, caller);
  // The app calls by the upstream's raw tool name; the DB stores the slugified
  // (prefixed) name. Match on the unslugified name (fall back to exact).
  const tool = tools.find(
    (candidate) =>
      ToolModel.unslugifyName(candidate.name) === toolName ||
      candidate.name === toolName,
  );
  if (!tool) {
    return jsonRpcError(
      reply,
      body.id,
      -32601,
      `No tool named "${toolName}" is available here. Call tools/list to see the available tools and use an exact name from it.`,
    );
  }
  const visibility = (
    tool.meta as { _meta?: { ui?: { visibility?: string[] } } } | null
  )?._meta?.ui?.visibility;
  if (visibility && !visibility.includes("app")) {
    return jsonRpcError(
      reply,
      body.id,
      -32601,
      `Tool "${toolName}" is not accessible from MCP Apps (visibility: [${visibility.join(", ")}])`,
    );
  }

  return null;
}

const serverAccessCache = new QuickLRU<string, McpServer>({
  maxSize: 500,
  maxAge: 30_000,
});

export default mcpServerProxyRoutes;
