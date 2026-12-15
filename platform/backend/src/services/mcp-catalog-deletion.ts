/**
 * Deleting a private MCP registry entry, for the delete routes and the
 * built-in tool alike. A delete cascades to every install of the entry and
 * its stored credentials, so it needs a delete grant on the entry. Callers
 * broadcast the change this returns.
 */
import { isBuiltInCatalogId } from "@archestra/shared";
import { assertNotManaged } from "@/auth/iac-managed-lock";
import { isMcpInstallationAdmin } from "@/auth/mcp-catalog-permissions";
import { InternalMcpCatalogModel } from "@/models";
import { openappaBatteriesService } from "@/openappa/batteries";
import { desktopBridgeControlService } from "@/services/desktop-mcp/desktop-bridge-control";
import {
  assertServerGuardrailsCanBeCommentedOut,
  commentOutServerGuardrails,
  serverRemovalBy,
} from "@/services/openappa-server-carry-over";
import { ResourcePermissions } from "@/services/resource-permissions";
import { ApiError } from "@/types";
import type { CarriedGuardrails } from "@/types/openappa-github-sync";

/**
 * The MCP servers and registry entries a delete changed, for a broadcast, and
 * what became of the server's Guardrails: the last server whose tools carry a
 * prefix comments its rules out when it is deleted. Absent when nothing in
 * the policy changed.
 */
type McpServersChange = {
  organizationId: string | null;
  catalogIds: string[];
  serverIds: string[];
  guardrailsRules?: CarriedGuardrails;
};

type CatalogItem = NonNullable<
  Awaited<ReturnType<typeof InternalMcpCatalogModel.findByName>>
>;

/** Delete an entry by id; null when the row was already gone. */
export async function deleteMcpCatalogItem(params: {
  id: string;
  organizationId: string;
  userId: string;
  /** When the request began, as its audit record says. */
  at?: Date;
}): Promise<McpServersChange | null> {
  const { id, organizationId, userId, at } = params;
  if (isBuiltInCatalogId(id)) {
    throw new ApiError(403, "Built-in catalog items cannot be deleted");
  }
  const isAdmin = await isMcpInstallationAdmin({ userId, organizationId });
  // Secret ids are enough here; the values stay sealed.
  const catalogItem = await InternalMcpCatalogModel.findById(id, {
    accessAction: "delete",
    userId,
    isAdmin,
    organizationId,
    expandSecrets: false,
  });
  if (!catalogItem) {
    throw new ApiError(404, "Catalog item not found");
  }
  return applyCatalogItemDelete({ catalogItem, organizationId, userId, at });
}

/** Delete an entry by name; null when the row was already gone. */
export async function deleteMcpCatalogItemByName(params: {
  name: string;
  organizationId: string;
  userId: string;
  /** When the request began, as its audit record says. */
  at?: Date;
}): Promise<McpServersChange | null> {
  const { name, organizationId, userId, at } = params;
  const catalogItem = await InternalMcpCatalogModel.findByName(name, {
    organizationId,
  });
  if (!catalogItem) {
    throw new ApiError(404, `Catalog item with name "${name}" not found`);
  }
  if (isBuiltInCatalogId(catalogItem.id)) {
    throw new ApiError(403, "Built-in catalog items cannot be deleted");
  }
  return applyCatalogItemDelete({ catalogItem, organizationId, userId, at });
}

// === Internal helpers ===

async function applyCatalogItemDelete(params: {
  catalogItem: Pick<
    CatalogItem,
    | "id"
    | "organizationId"
    | "serverType"
    | "name"
    | "toolPrefix"
    | "environmentId"
  >;
  organizationId: string;
  userId: string;
  at?: Date;
}): Promise<McpServersChange | null> {
  const { catalogItem } = params;
  // App-backed catalogs are created and removed through the Apps lifecycle;
  // deleting one here would orphan its app. (Mirrors the install/create guards.)
  if (catalogItem.serverType === "app") {
    throw new ApiError(
      400,
      "App-backed catalog items are managed through the Apps API and cannot be deleted here.",
    );
  }

  // Deletion cascades to every install and secret bag: reserved for admins
  // and a personal item's author, never conferred by a team `write` level.
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  await ResourcePermissions.require({
    organizationId: params.organizationId,
    userId: params.userId,
    resource: "mcpRegistry",
    scope: catalogItem.id,
    action: "delete",
  });
  // SPDX-SnippetEnd
  await assertNotManaged({
    organizationId: params.organizationId,
    kind: "mcpCatalog",
    ids: [catalogItem.id],
  });

  // The last server whose tools carry its prefix takes its Guardrails rules
  // along, commented out under a note: refused here, before anything is
  // deleted, when they could not be.
  const removal = await serverRemovalBy({
    organizationId: params.organizationId,
    userId: params.userId,
    catalogItem,
    at: params.at,
  });
  await assertServerGuardrailsCanBeCommentedOut(removal);

  const affectedSources =
    await InternalMcpCatalogModel.findDeleteCascadeSourceIds(catalogItem.id);
  const success = await InternalMcpCatalogModel.delete(catalogItem.id);
  if (!success) return null;
  await desktopBridgeControlService.notifyCatalogItemChanged(catalogItem);
  await openappaBatteriesService.recompileForCatalog(
    catalogItem.organizationId,
  );
  const guardrailsRules = await commentOutServerGuardrails(removal);
  return {
    organizationId: catalogItem.organizationId,
    catalogIds: affectedSources.catalogIds,
    serverIds:
      catalogItem.organizationId === null ? [] : affectedSources.serverIds,
    ...(guardrailsRules ? { guardrailsRules } : {}),
  };
}
