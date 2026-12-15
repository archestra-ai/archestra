// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { McpServerRuntimeManager } from "@/k8s/mcp-server-runtime";
// SPDX-SnippetEnd
import logger from "@/logging";
import { McpServerModel } from "@/models";
import type { McpServer } from "@/types";
import { syncToolsAdditively } from "./mcp-install-tool-sync";

/**
 * Existing description rows may predate complete snapshots. Rediscover
 * each installation once, adding any tools missing from the shared catalog
 * without pruning the tools and assignments from other installations.
 *
 * Driven by the `mcp_tool_description_backfill` periodic task. Each pass takes
 * a random batch, so installations that keep failing are retried on later
 * passes without holding the rest back. Once every installation has recorded, a pass is one empty read.
 */
export async function backfillMcpToolDescriptions(): Promise<void> {
  try {
    const servers = await McpServerModel.findMissingToolDescriptions({
      limit: BATCH_SIZE,
    });
    if (servers.length === 0) return;

    const outcomes: Outcome[] = [];
    for (let i = 0; i < servers.length; i += CONCURRENCY) {
      outcomes.push(
        ...(await Promise.all(
          servers.slice(i, i + CONCURRENCY).map(recordForServer),
        )),
      );
    }
    logger.info(
      {
        recorded: outcomes.filter((outcome) => outcome === "recorded").length,
        failed: outcomes.filter((outcome) => outcome === "failed").length,
        skipped: outcomes.filter((outcome) => outcome === "skipped").length,
      },
      "Backfilled per-installation MCP tool descriptions",
    );
  } catch (error) {
    logger.error(
      { err: error },
      "MCP tool description backfill failed; the next tick retries it",
    );
  }
}

// ===== Internal =====

/** Installations asked per pass. */
const BATCH_SIZE = 100;

/** Upstream `tools/list` calls in flight at once. */
const CONCURRENCY = 4;

type Outcome = "recorded" | "failed" | "skipped";

async function recordForServer(server: McpServer): Promise<Outcome> {
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // A background pass must not wake an idle deployment; a later pass records
  // it once demand has woken it.
  if (
    server.serverType === "local" &&
    McpServerRuntimeManager.isDeploymentDormant(server.id)
  ) {
    return "skipped";
  }
  // SPDX-SnippetEnd
  try {
    const tools = await McpServerModel.getToolsFromServer(server);
    await syncToolsAdditively({
      mcpServerId: server.id,
      catalogId: server.catalogId,
      backfill: true,
      tools,
    });
    return "recorded";
  } catch (error) {
    logger.debug(
      { err: error, serverId: server.id },
      "Could not backfill tool descriptions for MCP server; a later pass retries it",
    );
    return "failed";
  }
}
