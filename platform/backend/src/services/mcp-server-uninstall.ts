/**
 * Uninstalling an MCP server, for the uninstall route and the built-in tool
 * alike: the lifecycle rules decide who may, a local server's deployment
 * stops, and the row is soft-deleted so the trash can restore it with its
 * stored credentials. Callers broadcast the change.
 */
import { McpServerRuntimeManager } from "@/k8s/mcp-server-runtime";
import logger from "@/logging";
import { McpServerModel, MyListModel, PlaywrightRuntimeModel } from "@/models";
import { desktopMcpInstallService } from "@/services/desktop-mcp/desktop-mcp-install";
import {
  assertScopedLifecycleAuthorization,
  findMcpServerInOrganization,
} from "@/services/mcp-installation-access";
import {
  ApiError,
  type InternalMcpCatalogServerType,
  type McpServer,
} from "@/types";

/** Uninstall one MCP server; false when the row was already gone. */
export async function uninstallMcpServer(params: {
  id: string;
  organizationId: string;
  userId: string;
}): Promise<boolean> {
  const { id: mcpServerId, organizationId, userId } = params;
  // The server table has no organization id; resolve it through the same
  // owner/team organization fence used by bulk uninstall.
  const mcpServer = await findMcpServerInOrganization(
    mcpServerId,
    organizationId,
  );

  if (!mcpServer) {
    throw new ApiError(404, "MCP server not found");
  }
  await assertNotManagedPlaywrightRuntime(mcpServer);

  // Prevent deletion of built-in MCP servers
  if (mcpServer.serverType === "builtin") {
    throw new ApiError(400, "Cannot delete built-in MCP servers");
  }

  // App backing servers are owned by the Apps lifecycle. Deleting one here
  // would orphan the app (FK set null) and strip its launch-tool surface — the
  // app must be deleted via the Apps API instead.
  if (mcpServer.serverType === "app") {
    throw new ApiError(
      400,
      "App servers are managed via the Apps API; delete the app instead.",
    );
  }

  await assertScopedLifecycleAuthorization({
    mcpServer,
    userId,
    organizationId,
    action: "revoke",
  });

  // For local servers, stop the server (this will delete the K8s Secret)
  if (mcpServer.serverType === "local") {
    try {
      await McpServerRuntimeManager.stopServer(mcpServerId);
      logger.info(
        { mcpServerId },
        "Stopped K8s deployment and deleted K8s Secret for local MCP server",
      );
    } catch (error) {
      logger.error(
        { err: error, mcpServerId },
        "Failed to stop local MCP server deployment",
      );
      // Continue with deletion even if pod stop fails
    }
  }

  // Soft-delete RETAINS the DB secret row so restore recovers stored
  // credentials — only the live K8s Secret was torn down by stopServer above.
  // (A future purge is responsible for deleting retained secret rows.)

  // Soft-delete the MCP server record (uninstall = recoverable delete).
  const success = await McpServerModel.delete(mcpServerId);
  if (success) {
    if (mcpServer.ownerId === userId) {
      await MyListModel.removeUninstalledCatalog({
        userId,
        catalogId: mcpServer.catalogId,
      });
    }
    await syncDeviceAfterDesktopInstallChange(mcpServer);
  }
  return success;
}

export async function assertNotManagedPlaywrightRuntime(
  server: McpServer,
): Promise<void> {
  if (await PlaywrightRuntimeModel.isManagedCatalog(server.catalogId)) {
    throw new ApiError(
      400,
      "The Playwright browser runtime is managed automatically.",
    );
  }
}

/**
 * A desktop MCP installation was removed or restored: the owner's device gets
 * its config again, so the MCP server stops or starts there.
 */
export async function syncDeviceAfterDesktopInstallChange(mcpServer: {
  serverType: InternalMcpCatalogServerType;
  ownerId: string | null;
}): Promise<void> {
  if (mcpServer.serverType !== "desktop_mcp") return;
  await desktopMcpInstallService.notifyDeviceOfUser(mcpServer.ownerId);
}
