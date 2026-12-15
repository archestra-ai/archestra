import type { Transaction } from "@/database";
import type McpServerModel from "@/models/mcp-server";
import McpServerToolDescriptionModel from "@/models/mcp-server-tool-description";
import ToolModel from "@/models/tool";
import { mintCatalogToolNames } from "@/services/mcp-tool-names";
import type { Tool } from "@/types";

type ReportedByServer = Awaited<
  ReturnType<typeof McpServerModel.getToolsFromServer>
>;

/** A tool as one installation's MCP server reported it, named for its catalog item. */
type ReportedTool = Parameters<
  typeof ToolModel.bulkCreateToolsIfNotExists
>[0][number] & { rawToolName: string };

/**
 * Record a complete installation snapshot and add newly discovered tools
 * without rewriting existing definitions or removing any assignments. Used
 * for backfill and for desktop installations running different versions.
 */
export async function syncToolsAdditively(params: {
  /** The installation whose server reported the tools. */
  mcpServerId: string;
  catalogId: string;
  backfill?: boolean;
  tools: ReportedByServer;
}): Promise<{ created: Tool[]; unchanged: Tool[] }> {
  const { catalogId, tools } = params;
  const reported = await prepareInstallTools(catalogId, tools);
  const reportedNames = new Set(reported.map((tool) => tool.name));
  const stored = (await ToolModel.findSyncedByCatalogId(catalogId)).filter(
    (tool) => reportedNames.has(tool.name),
  );
  const storedNames = new Set(stored.map((tool) => tool.name));
  const created = await ToolModel.bulkCreateToolsIfNotExists(
    reported.filter((tool) => !storedNames.has(tool.name)),
  );
  // A cloned catalog item starts with the tools of its source, hidden until a
  // server confirms them: keep the ones this server reports and drop the
  // rest, as an install of each other server type does.
  if (
    !params.backfill &&
    (await ToolModel.countProvisionalForCatalog(catalogId)) > 0
  ) {
    await ToolModel.reconcileClonedCatalogTools({
      catalogId,
      discoveredToolNames: reportedNames,
    });
  }
  const unchanged = await ToolModel.getByIds(stored.map((tool) => tool.id));
  // Each installation keeps the descriptions its own server reported.
  await recordInstallToolDescriptions({
    mcpServerId: params.mcpServerId,
    syncedTools: [...created, ...unchanged],
    backfill: params.backfill,
    reported,
  });
  return { created, unchanged };
}

export async function prepareInstallTools(
  catalogId: string,
  tools: ReportedByServer,
): Promise<ReportedTool[]> {
  const toolNameFor = await mintCatalogToolNames({
    catalogId,
    rawToolNames: tools.map((tool) => tool.name),
  });
  return tools.map((tool) => ({
    name: toolNameFor(tool.name),
    rawToolName: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    meta: {
      _meta: tool._meta,
      annotations: tool.annotations,
      outputSchema: tool.outputSchema,
    },
    catalogId,
  }));
}

/**
 * Record what one installation's `tools/list` reported, after its tools were
 * synced into the shared rows. `syncedTools` are the rows the sync returned;
 * `reported` is the list the installation sent.
 */
export async function recordInstallToolDescriptions(params: {
  mcpServerId: string;
  tx?: Transaction;
  backfill?: boolean;
  syncedTools: Array<Pick<Tool, "id" | "rawName" | "description">>;
  reported: Array<{ rawToolName?: string; description: string | null }>;
}): Promise<void> {
  const reportedByRawName = new Map(
    params.reported.flatMap((tool) =>
      tool.rawToolName ? [[tool.rawToolName, tool.description] as const] : [],
    ),
  );
  await McpServerToolDescriptionModel.replaceForServer({
    mcpServerId: params.mcpServerId,
    tx: params.tx,
    backfill: params.backfill,
    descriptions: params.syncedTools.map((tool) => ({
      toolId: tool.id,
      // A row matched by a concurrent sync may hold another installation's
      // text, so prefer what this installation reported for the tool.
      description:
        tool.rawName !== null && reportedByRawName.has(tool.rawName)
          ? (reportedByRawName.get(tool.rawName) ?? null)
          : tool.description,
    })),
  });
}
