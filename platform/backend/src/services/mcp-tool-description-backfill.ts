// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { McpServerRuntimeManager } from "@/k8s/mcp-server-runtime";
// SPDX-SnippetEnd
import logger from "@/logging";
import { McpServerModel, McpServerToolDescriptionModel } from "@/models";
import type { McpServer } from "@/types";
import { syncInstallTools } from "./mcp-install-tool-sync";

/**
 * Fill missing snapshots and recheck siblings when discovery adds tools.
 * Use each installation's own credentials and keep serving its last complete
 * snapshot until the recheck succeeds, even when periodic refresh is off.
 *
 * Driven by the `mcp_tool_description_backfill` periodic task. Each pass takes
 * a random batch, so installations that keep failing are retried on later
 * passes without holding the rest back. When caught up, a pass is one empty read.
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
    // Count only upstream discovery failures. A failed database write must
    // not weaken protection for a connection that responded successfully.
    const tools = await McpServerModel.getToolsFromServer(server).catch(
      async (error: unknown) => {
        await McpServerToolDescriptionModel.recordDiscoveryFailure(server);
        throw error;
      },
    );
    await syncInstallTools(server, tools, "backfill");
    return "recorded";
  } catch (error) {
    logger.debug(
      { err: error, serverId: server.id },
      "Could not backfill tool descriptions for MCP server; a later pass retries it",
    );
    return "failed";
  }
}
