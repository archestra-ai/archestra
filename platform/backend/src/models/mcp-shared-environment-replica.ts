import { and, eq, inArray, isNotNull, isNull, notInArray } from "drizzle-orm";
import db, { schema, type Transaction, withDbTransaction } from "@/database";
import { notDeleted } from "@/database/schemas/soft-deletable-table";
import { hardDelete } from "@/database/soft-delete";
import {
  constructFrozenMcpDeploymentName,
  constructLegacyMultitenantMcpDeploymentName,
} from "@/k8s/deployment-names";
import logger from "@/logging";
import type { McpServer } from "@/types";
import { uuidv5 } from "@/utils/uuid";
import McpHttpSessionModel from "./mcp-http-session";
import { port } from "./ports";

type CatalogRow = typeof schema.internalMcpCatalogTable.$inferSelect;

/**
 * Environment replicas of self-hosted MCP servers.
 *
 * A self-hosted server shared with further environments runs a copy in each
 * of them, so a caller there reaches a pod in its own environment's namespace,
 * under its own environment's network egress policy. Each copy is stored the
 * way the runtime already understands a deployment:
 *
 * - a hidden variant catalog row per shared environment
 *   (`parentCatalogItemId` = the server, `environmentId` = that environment),
 *   holding the server's runtime configuration;
 * - a replica install per install of the server and shared environment
 *   (`replicaOfId` = the install), holding the install's credentials and
 *   owner, with its own deployment name.
 *
 * The runtime places and polices each replica from its variant's environment,
 * as it does any install. Ids are derived from the server, install and
 * environment, so every writer computes the same rows.
 */
class McpSharedEnvironmentReplicaModel {
  static variantCatalogId(params: {
    catalogId: string;
    environmentId: string;
  }): string {
    return uuidv5(
      `archestra:shared-environment-variant:${params.environmentId}`,
      params.catalogId,
    );
  }

  static replicaId(params: {
    mcpServerId: string;
    environmentId: string;
  }): string {
    return uuidv5(
      `archestra:shared-environment-replica:${params.environmentId}`,
      params.mcpServerId,
    );
  }

  /** The server as stored, or null when it is gone or soft-deleted. */
  static async findRootCatalog(catalogId: string): Promise<CatalogRow | null> {
    const [row] = await db
      .select()
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          eq(schema.internalMcpCatalogTable.id, catalogId),
          isNull(schema.internalMcpCatalogTable.parentCatalogItemId),
          notDeleted(schema.internalMcpCatalogTable),
        ),
      );
    return row ?? null;
  }

  /**
   * Every self-hosted server that has replicas or should have them: shared
   * with an environment, or still holding a variant from an earlier share.
   */
  static async findCatalogIdsToReconcile(): Promise<string[]> {
    const catalog = schema.internalMcpCatalogTable;
    const shared = schema.internalMcpCatalogSharedEnvironmentsTable;
    const [sharedRows, variantRows] = await Promise.all([
      db
        .selectDistinct({ id: shared.catalogId })
        .from(shared)
        .innerJoin(catalog, eq(catalog.id, shared.catalogId))
        .where(eq(catalog.serverType, "local")),
      db
        .selectDistinct({ id: catalog.parentCatalogItemId })
        .from(catalog)
        .where(isNotNull(catalog.parentCatalogItemId)),
    ]);
    const ids = new Set(sharedRows.map((row) => row.id));
    for (const row of variantRows) {
      if (row.id) ids.add(row.id);
    }
    return [...ids];
  }

  /** The server's variants, one per environment it runs a copy in. */
  static async findVariants(
    catalogId: string,
  ): Promise<{ id: string; environmentId: string }[]> {
    const rows = await db
      .select({
        id: schema.internalMcpCatalogTable.id,
        environmentId: schema.internalMcpCatalogTable.environmentId,
      })
      .from(schema.internalMcpCatalogTable)
      .where(eq(schema.internalMcpCatalogTable.parentCatalogItemId, catalogId));
    // Only rows this model wrote: the built-in browser keeps its own variants
    // under the same parent column.
    return rows.flatMap((row) =>
      row.environmentId &&
      row.id ===
        McpSharedEnvironmentReplicaModel.variantCatalogId({
          catalogId,
          environmentId: row.environmentId,
        })
        ? [{ id: row.id, environmentId: row.environmentId }]
        : [],
    );
  }

  /** The replicas of every install of the server. */
  static async findReplicasForCatalog(catalogId: string): Promise<McpServer[]> {
    const variants =
      await McpSharedEnvironmentReplicaModel.findVariants(catalogId);
    if (variants.length === 0) return [];
    return db
      .select()
      .from(schema.mcpServersTable)
      .where(
        and(
          inArray(
            schema.mcpServersTable.catalogId,
            variants.map((variant) => variant.id),
          ),
          isNotNull(schema.mcpServersTable.replicaOfId),
        ),
      );
  }

  static async findReplicasOf(mcpServerId: string): Promise<McpServer[]> {
    return db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.replicaOfId, mcpServerId));
  }

  /**
   * The install's replica in an environment, or null when there is none yet.
   */
  static async findReplica(params: {
    mcpServerId: string;
    environmentId: string;
  }): Promise<McpServer | null> {
    const [row] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(
        and(
          eq(
            schema.mcpServersTable.id,
            McpSharedEnvironmentReplicaModel.replicaId(params),
          ),
          eq(schema.mcpServersTable.replicaOfId, params.mcpServerId),
          notDeleted(schema.mcpServersTable),
        ),
      );
    return row ?? null;
  }

  /**
   * Writes the variants and replicas the server needs: one variant per
   * environment, one replica per install and environment. Rows that exist are
   * brought in line with the server and the install. Returns the replicas,
   * marking the ones this call created.
   */
  static async upsert(params: {
    catalog: CatalogRow;
    installs: McpServer[];
    environmentIds: string[];
  }): Promise<{ server: McpServer; created: boolean }[]> {
    const { catalog, installs, environmentIds } = params;
    if (environmentIds.length === 0) return [];
    return withDbTransaction(async (tx) => {
      const result: { server: McpServer; created: boolean }[] = [];
      for (const environmentId of environmentIds) {
        const variantId = await upsertVariant({
          tx,
          catalog,
          environmentId,
        });
        for (const install of installs) {
          result.push(
            await upsertReplica({ tx, install, variantId, environmentId }),
          );
        }
      }
      return result;
    });
  }

  /**
   * Tears down replicas' deployments and deletes their rows. A replica whose
   * deployment can't be torn down keeps its row, so the next reconcile tries
   * again; with `strictCleanup` the failure is thrown instead.
   */
  static async remove(
    replicas: McpServer[],
    options: { strictCleanup: boolean },
  ): Promise<void> {
    if (replicas.length === 0) return;
    const runtime = await port("mcpServerRuntime");
    const removed: string[] = [];
    for (const replica of replicas) {
      try {
        await McpHttpSessionModel.deleteByMcpServerId(replica.id);
        if (replica.serverType === "local") {
          await runtime.removeMcpServer(replica.id);
        }
        removed.push(replica.id);
      } catch (error) {
        logger.error(
          { err: error, mcpServerId: replica.id },
          "Failed to tear down an environment replica of an MCP server",
        );
        if (options.strictCleanup) throw error;
      }
    }
    if (removed.length === 0) return;
    await hardDelete(
      db,
      schema.mcpServersTable,
      inArray(schema.mcpServersTable.id, removed),
    );
  }

  /**
   * Removes the server's variants outside `keepEnvironmentIds`. Their
   * replicas must already be gone: a variant still holding one fails here.
   */
  static async deleteVariantsExcept(params: {
    catalogId: string;
    keepEnvironmentIds: string[];
  }): Promise<void> {
    const variants = await McpSharedEnvironmentReplicaModel.findVariants(
      params.catalogId,
    );
    const ids = variants
      .filter(
        (variant) => !params.keepEnvironmentIds.includes(variant.environmentId),
      )
      .map((variant) => variant.id);
    if (ids.length === 0) return;
    await hardDelete(
      db,
      schema.internalMcpCatalogTable,
      and(
        inArray(schema.internalMcpCatalogTable.id, ids),
        notInArray(
          schema.internalMcpCatalogTable.id,
          db
            .select({ catalogId: schema.mcpServersTable.catalogId })
            .from(schema.mcpServersTable),
        ),
      ),
    );
  }
}

export default McpSharedEnvironmentReplicaModel;

// ===== Internal helpers =====

/**
 * Columns a variant takes from the server it copies. Everything the runtime
 * reads to build a deployment comes along; only identity, placement and the
 * fields that make sense on the listed server alone stay behind.
 */
function variantValues(params: {
  catalog: CatalogRow;
  id: string;
  environmentId: string;
}): typeof schema.internalMcpCatalogTable.$inferInsert {
  const { catalog, id, environmentId } = params;
  const name = `${catalog.name}-${environmentId}`;
  return {
    ...catalog,
    id,
    name,
    parentCatalogItemId: catalog.id,
    childName: environmentId,
    environmentId,
    deploymentName: catalog.multitenant
      ? constructLegacyMultitenantMcpDeploymentName(id, name)
      : null,
    // Tools stay on the server; a variant is never resolved by tool prefix.
    toolPrefix: null,
    dynamicConnectionMcpServerId: null,
    clonedFrom: null,
    catalogReinstallRequired: false,
    createdAt: undefined,
    updatedAt: new Date(),
    deletedAt: null,
  };
}

async function upsertVariant(params: {
  tx: Transaction;
  catalog: CatalogRow;
  environmentId: string;
}): Promise<string> {
  const { tx, catalog, environmentId } = params;
  const id = McpSharedEnvironmentReplicaModel.variantCatalogId({
    catalogId: catalog.id,
    environmentId,
  });
  const values = variantValues({ catalog, id, environmentId });
  const { id: _id, createdAt: _createdAt, deploymentName, ...set } = values;
  await tx
    .insert(schema.internalMcpCatalogTable)
    .values(values)
    .onConflictDoUpdate({
      target: schema.internalMcpCatalogTable.id,
      // A multitenant variant keeps the deployment name it was created with,
      // as the server itself does; a variant that becomes multitenant gets one.
      set: catalog.multitenant ? set : { ...set, deploymentName },
    });
  if (catalog.multitenant) {
    await tx
      .update(schema.internalMcpCatalogTable)
      .set({ deploymentName })
      .where(
        and(
          eq(schema.internalMcpCatalogTable.id, id),
          isNull(schema.internalMcpCatalogTable.deploymentName),
        ),
      );
  }
  return id;
}

async function upsertReplica(params: {
  tx: Transaction;
  install: McpServer;
  variantId: string;
  environmentId: string;
}): Promise<{ server: McpServer; created: boolean }> {
  const { tx, install, variantId, environmentId } = params;
  const id = McpSharedEnvironmentReplicaModel.replicaId({
    mcpServerId: install.id,
    environmentId,
  });
  const mirrored = {
    name: install.name,
    catalogId: variantId,
    replicaOfId: install.id,
    serverType: install.serverType,
    secretId: install.secretId,
    environmentValues: install.environmentValues,
    createdByServiceAccountId: install.createdByServiceAccountId,
    ownerId: install.ownerId,
    teamId: install.teamId,
    scope: install.scope,
    hibernationMode: install.hibernationMode,
  };
  const [existing] = await tx
    .select({ id: schema.mcpServersTable.id })
    .from(schema.mcpServersTable)
    .where(eq(schema.mcpServersTable.id, id));
  const [server] = await tx
    .insert(schema.mcpServersTable)
    .values({
      id,
      ...mirrored,
      deploymentName: constructFrozenMcpDeploymentName(install.name, id),
      localInstallationStatus: "idle",
    })
    .onConflictDoUpdate({
      target: schema.mcpServersTable.id,
      set: { ...mirrored, deletedAt: null, updatedAt: new Date() },
    })
    .returning();
  return { server, created: existing === undefined };
}
