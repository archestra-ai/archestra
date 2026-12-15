import { ARCHESTRA_MCP_CATALOG_ID } from "@archestra/shared";
import type { TargetInstallCaller } from "@/clients/mcp-client";
import { McpServerToolDescriptionModel } from "@/models";
import type { Tool } from "@/types";

/**
 * Show the tools reported by the installation that would execute each call.
 * Without a connection keep search's existing setup guidance. Until the first
 * complete sync, use recorded descriptions but don't infer absence.
 */
export async function describeToolsForCaller<
  T extends Pick<
    Tool,
    "id" | "name" | "catalogId" | "rawName" | "parameters" | "meta"
  > & { description: string | null },
>(params: {
  tools: T[];
  agentId: string;
  tokenAuth?: TargetInstallCaller;
  /** Search already resolved every tool for availability. */
  installByToolName?: ReadonlyMap<string, string>;
}): Promise<T[]> {
  const { tools, agentId, tokenAuth } = params;
  if (
    !tools.some(
      (tool) => tool.catalogId && tool.catalogId !== ARCHESTRA_MCP_CATALOG_ID,
    )
  ) {
    return tools;
  }
  let { installByToolName } = params;
  if (!installByToolName) {
    // Dynamic import: mcp-client reaches the built-in tools that call this.
    const { default: mcpClient } = await import("@/clients/mcp-client");
    const resolved = await mcpClient.resolveToolInstallsForCaller({
      agentId,
      tokenAuth,
      tools,
    });
    installByToolName = resolved.installByToolName;
  }
  return toolsForInstalls(tools, installByToolName);
}

export async function toolsForInstalls<
  T extends Pick<Tool, "id" | "name" | "description">,
>(tools: T[], installByToolName: ReadonlyMap<string, string>): Promise<T[]> {
  const pairs = tools.flatMap((tool) => {
    const mcpServerId = installByToolName.get(tool.name);
    return mcpServerId ? [{ mcpServerId, toolId: tool.id }] : [];
  });
  const snapshots = await McpServerToolDescriptionModel.findForPairs(pairs);
  return tools.flatMap((tool) => {
    const mcpServerId = installByToolName.get(tool.name);
    const snapshot = mcpServerId ? snapshots.get(mcpServerId) : undefined;
    if (snapshot?.descriptions.has(tool.id)) {
      return [
        { ...tool, description: snapshot.descriptions.get(tool.id) ?? null },
      ];
    }
    return snapshot?.complete ? [] : [tool];
  });
}
