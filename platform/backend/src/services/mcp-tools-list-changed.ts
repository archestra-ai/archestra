import logger from "@/logging";
import { McpServerModel } from "@/models";
import { trackBackgroundWork } from "@/utils/background-work";

/**
 * Re-syncs an installation's tool snapshot when an installed MCP server announces
 * `notifications/tools/list_changed`.
 *
 * The platform's MCP client registers {@link onToolListChanged} on every
 * connection it holds to an installed server, so this only hears servers that
 * currently have an open connection (an idle-evicted or never-used install
 * announces nothing; the reload endpoint and the periodic refresher still
 * cover those).
 *
 * Coalesce bursts only within one installation: two accounts on the
 * same server can announce different lists. An announcement during a sync
 * queues another sync for that installation.
 *
 * Re-syncing goes through `reloadToolsForServer` without waking a hibernated
 * deployment. Failures are logged and dropped; they never reach the
 * connection or the request that was in flight when the notification came.
 */
class McpToolListChangedSync {
  private static readonly COALESCE_WINDOW_MS = 1_000;

  // Installations with an open coalescing window. Scheduling state, not a cache:
  // an entry lives for exactly one window and is bounded by installation count.
  private pendingServerIds = new Set<string>();
  // Tail of each installation's re-sync chain, so syncs of one installation never
  // overlap. Removed once the chain drains.
  private syncChains = new Map<string, Promise<void>>();

  /**
   * Schedule a coalesced re-sync of one installation.
   * Never throws; the work is tracked for shutdown and test teardown.
   */
  onToolListChanged(mcpServerId: string): void {
    trackBackgroundWork(this.coalesce(mcpServerId));
  }

  private async coalesce(mcpServerId: string): Promise<void> {
    try {
      if (this.pendingServerIds.has(mcpServerId)) return;
      this.pendingServerIds.add(mcpServerId);
      await sleep(McpToolListChangedSync.COALESCE_WINDOW_MS);
      this.pendingServerIds.delete(mcpServerId);
      await this.enqueueSync(mcpServerId);
    } catch (error) {
      logger.warn(
        { err: error, mcpServerId },
        "Failed to schedule MCP tools re-sync after tools/list_changed",
      );
    }
  }

  private async enqueueSync(mcpServerId: string): Promise<void> {
    const previous = this.syncChains.get(mcpServerId) ?? Promise.resolve();
    const run = previous.then(() => this.resync(mcpServerId));
    this.syncChains.set(mcpServerId, run);
    try {
      await run;
    } finally {
      if (this.syncChains.get(mcpServerId) === run) {
        this.syncChains.delete(mcpServerId);
      }
    }
  }

  private async resync(mcpServerId: string): Promise<void> {
    try {
      // Re-read: the install may have been removed while the window was open.
      const server = await McpServerModel.findById(mcpServerId);
      if (!server) {
        return;
      }
      // Dynamic import: mcp-reinstall reaches back into the MCP client.
      const { reloadToolsForServer } = await import("@/services/mcp-reinstall");
      const result = await reloadToolsForServer(
        server,
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        { wake: false },
        // SPDX-SnippetEnd
      );
      if (result.created || result.updated || result.deleted) {
        logger.info(
          { serverId: server.id, serverName: server.name, ...result },
          "MCP server announced a tool change; tool catalog re-synced",
        );
      }
    } catch (error) {
      logger.warn(
        { err: error, mcpServerId },
        "MCP tools re-sync after tools/list_changed failed",
      );
    }
  }
}

export const mcpToolListChangedSync = new McpToolListChangedSync();

// =============================================================================
// Internal helpers
// =============================================================================

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}
