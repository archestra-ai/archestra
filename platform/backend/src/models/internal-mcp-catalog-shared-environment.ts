import {
  type AnyColumn,
  and,
  eq,
  inArray,
  notInArray,
  type SQL,
  sql,
} from "drizzle-orm";
import db, { schema, withDbTransaction } from "@/database";

/**
 * The additional environments MCP servers are shared with (see the
 * `internal_mcp_catalog_shared_environment` schema). A server's home
 * environment is never stored here.
 */
class InternalMcpCatalogSharedEnvironmentModel {
  /** Shared environment IDs of several servers in one query (no N+1). */
  static async getEnvironmentIdsForCatalogs(
    catalogIds: string[],
  ): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    for (const id of catalogIds) {
      map.set(id, []);
    }
    if (catalogIds.length === 0) return map;

    const table = schema.internalMcpCatalogSharedEnvironmentsTable;
    const rows = await db
      .select({
        catalogId: table.catalogId,
        environmentId: table.environmentId,
      })
      .from(table)
      .where(inArray(table.catalogId, catalogIds))
      .orderBy(table.createdAt, table.environmentId);

    for (const { catalogId, environmentId } of rows) {
      map.get(catalogId)?.push(environmentId);
    }
    return map;
  }

  /**
   * A server's shared environment IDs as a column of the query that reads the
   * server, in the order {@link getEnvironmentIdsForCatalogs} gives, so a list
   * read decorates its rows without another statement.
   */
  static environmentIdsColumn(catalogIdColumn: AnyColumn): SQL<string[]> {
    const table = schema.internalMcpCatalogSharedEnvironmentsTable;
    return sql<
      string[]
    >`coalesce((select array_agg(${table.environmentId}::text order by ${table.createdAt}, ${table.environmentId}) from ${table} where ${table.catalogId} = ${catalogIdColumn}), '{}'::text[])`;
  }

  static async getEnvironmentIds(catalogId: string): Promise<string[]> {
    const map =
      await InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIdsForCatalogs(
        [catalogId],
      );
    return map.get(catalogId) ?? [];
  }

  /** Makes `environmentIds` the server's whole shared set. */
  static async replace(params: {
    catalogId: string;
    environmentIds: string[];
  }): Promise<void> {
    const table = schema.internalMcpCatalogSharedEnvironmentsTable;
    const environmentIds = [...new Set(params.environmentIds)];
    await withDbTransaction(async (tx) => {
      await tx
        .delete(table)
        .where(
          and(
            eq(table.catalogId, params.catalogId),
            environmentIds.length > 0
              ? notInArray(table.environmentId, environmentIds)
              : undefined,
          ),
        );
      if (environmentIds.length === 0) return;
      await tx
        .insert(table)
        .values(
          environmentIds.map((environmentId) => ({
            catalogId: params.catalogId,
            environmentId,
          })),
        )
        .onConflictDoNothing();
    });
  }

  /** The servers shared with an environment. */
  static async getCatalogIdsForEnvironment(
    environmentId: string,
  ): Promise<string[]> {
    const table = schema.internalMcpCatalogSharedEnvironmentsTable;
    const rows = await db
      .select({ catalogId: table.catalogId })
      .from(table)
      .where(eq(table.environmentId, environmentId));
    return rows.map((row) => row.catalogId);
  }

  /**
   * Stops sharing a server with one environment. Used when that environment
   * becomes the server's home, which never appears in its own shared set.
   */
  static async remove(params: {
    catalogId: string;
    environmentId: string;
  }): Promise<void> {
    const table = schema.internalMcpCatalogSharedEnvironmentsTable;
    await db
      .delete(table)
      .where(
        and(
          eq(table.catalogId, params.catalogId),
          eq(table.environmentId, params.environmentId),
        ),
      );
  }
}

export default InternalMcpCatalogSharedEnvironmentModel;
