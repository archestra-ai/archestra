import { withDbTransaction } from "@/database";
import McpServerToolDescriptionModel from "@/models/mcp-server-tool-description";
import ToolModel from "@/models/tool";
import { mintCatalogToolNames } from "@/services/mcp-tool-names";
import type { CommonMcpToolDefinition, McpServer, Tool } from "@/types";

/**
 * A full tools/list belongs to the installation that supplied the credentials.
 * Publish its membership and the shared definitions in a single transaction.
 * Desktop servers and upgrade backfills only add missing definitions.
 */
export async function syncInstallTools(
  server: McpServer,
  tools: CommonMcpToolDefinition[],
  mode: "install" | "refresh" | "desktop" | "backfill",
) {
  const { catalogId, id: mcpServerId } = server;
  const result = await withDbTransaction(async (tx) => {
    const current = await McpServerToolDescriptionModel.beginSnapshot(
      tx,
      server,
      mode === "backfill",
    );
    if (!current) {
      if (mode === "backfill")
        return { created: [], updated: [], unchanged: [], deleted: [] };
      throw new Error(
        "The MCP connection changed during tool discovery. Refresh tools again.",
      );
    }
    // A sibling's longer names can shorten the prefix and rename shared
    // rows. Mint under the catalog lock so we match the same tool IDs.
    const toolNameFor = await mintCatalogToolNames({
      catalogId,
      tx,
      rawToolNames: tools.map((tool) => tool.name),
    });
    const reported = tools.map((tool) => ({
      name: toolNameFor(tool.name),
      rawToolName: tool.name,
      description: tool.description ?? null,
      parameters: tool.inputSchema,
      meta: {
        _meta: tool._meta,
        annotations: tool.annotations,
        outputSchema: tool.outputSchema,
      },
      catalogId,
    }));
    const byRawName = new Map(
      reported.map((t) => [t.rawToolName, t.description]),
    );
    let changes: Awaited<ReturnType<typeof ToolModel.syncToolsForCatalog>>;
    if (mode === "refresh") {
      changes = await ToolModel.syncToolsForCatalog(reported, {
        tx,
        mcpServerId,
      });
    } else {
      // Install keeps the existing schema-update behavior. Additive discovery
      // never lets an older desktop or a backfill rewrite a shared definition.
      let unchanged: Tool[] = [];
      if (mode !== "install") {
        const names = new Set(reported.map((t) => t.name));
        unchanged = (
          await ToolModel.findSyncedByCatalogId(catalogId, tx)
        ).filter((t) => names.has(t.name));
      }
      const storedNames = new Set(unchanged.map((t) => t.name));
      const created = await ToolModel.bulkCreateToolsIfNotExists(
        reported.filter((t) => !storedNames.has(t.name)),
        {
          tx,
          recheckSiblingsOf:
            server.serverType === "desktop_mcp" ? undefined : mcpServerId,
        },
      );
      changes = { created, updated: [], unchanged, deleted: [] };
    }
    if (mode === "refresh" && changes.created.length > 0) {
      await McpServerToolDescriptionModel.requestSiblingRefresh(
        tx,
        catalogId,
        mcpServerId,
      );
    }
    const synced = [
      ...changes.created,
      ...changes.updated,
      ...changes.unchanged,
    ];
    await McpServerToolDescriptionModel.replaceForServer({
      tx,
      mcpServerId,
      descriptions: synced.map((tool) => ({
        toolId: tool.id,
        description:
          tool.rawName !== null && byRawName.has(tool.rawName)
            ? (byRawName.get(tool.rawName) ?? null)
            : tool.description,
      })),
    });
    return changes;
  });
  if (
    mode === "desktop" &&
    (await ToolModel.countProvisionalForCatalog(catalogId)) > 0
  ) {
    await ToolModel.reconcileClonedCatalogTools({
      catalogId,
      discoveredToolNames: new Set(
        [...result.created, ...result.unchanged].map((tool) => tool.name),
      ),
    });
  }
  return result;
}
