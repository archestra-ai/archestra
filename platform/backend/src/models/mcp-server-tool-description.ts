import { and, eq, inArray, notInArray, sql, isNull } from "drizzle-orm";
import db, { schema, type Transaction } from "@/database";

/**
 * Tool descriptions as each MCP server installation reported them. See the
 * `mcp_server_tool_descriptions` schema for why the shared `tools` row is not
 * enough.
 */
class McpServerToolDescriptionModel {
  /** Acquire locks in the same order on every install, refresh and backfill.
   * Shared tools have nullable unique-key columns, so concurrent insertions
   * cannot rely on ON CONFLICT to select the same tool id. The marker commits
   * with the tools, even when the upstream list is empty.
   */
  static async beginSnapshot(
    tx: Transaction,
    server: Pick<
      typeof schema.mcpServersTable.$inferSelect,
      "id" | "catalogId" | "secretId"
    >,
    backfill: boolean,
  ) {
    const catalogs = schema.internalMcpCatalogTable;
    const servers = schema.mcpServersTable;
    await tx
      .select({ id: catalogs.id })
      .from(catalogs)
      .where(eq(catalogs.id, server.catalogId))
      .for("update");
    // Discard discovery that raced with a credential swap or uninstall, and
    // don't let a slow backfill overwrite a completed refresh.
    const [updated] = await tx
      .update(servers)
      .set({
        toolsDiscoveredAt: new Date(),
        updatedAt: sql`${servers.updatedAt}`,
      })
      .where(
        and(
          eq(servers.id, server.id),
          eq(servers.catalogId, server.catalogId),
          isNull(servers.deletedAt),
          server.secretId === null
            ? isNull(servers.secretId)
            : eq(servers.secretId, server.secretId),
          backfill ? isNull(servers.toolsDiscoveredAt) : undefined,
        ),
      )
      .returning({ id: servers.id });
    return Boolean(updated);
  }

  static async replaceForServer(params: {
    mcpServerId: string;
    tx: Transaction;
    descriptions: Array<{ toolId: string; description: string | null }>;
  }): Promise<void> {
    const { mcpServerId, descriptions, tx } = params;
    const toolIds = descriptions.map((entry) => entry.toolId);
    await tx
      .delete(schema.mcpServerToolDescriptionsTable)
      .where(
        and(
          eq(schema.mcpServerToolDescriptionsTable.mcpServerId, mcpServerId),
          toolIds.length > 0
            ? notInArray(schema.mcpServerToolDescriptionsTable.toolId, toolIds)
            : undefined,
        ),
      );
    if (descriptions.length === 0) {
      return;
    }
    await tx
      .insert(schema.mcpServerToolDescriptionsTable)
      .values(
        descriptions.map((entry) => ({
          mcpServerId,
          toolId: entry.toolId,
          description: entry.description,
        })),
      )
      .onConflictDoUpdate({
        target: [
          schema.mcpServerToolDescriptionsTable.mcpServerId,
          schema.mcpServerToolDescriptionsTable.toolId,
        ],
        set: {
          description: sql`excluded.description`,
          updatedAt: new Date(),
        },
      });
  }

  /** Read the snapshot and its completeness in one statement. A left join
   * distinguishes a successful empty list from an installation awaiting backfill.
   */
  static async findForPairs(
    pairs: Array<{ mcpServerId: string; toolId: string }>,
  ) {
    const byServer = new Map<
      string,
      { complete: boolean; descriptions: Map<string, string | null> }
    >();
    if (!pairs.length) return byServer;
    const servers = schema.mcpServersTable;
    const descriptions = schema.mcpServerToolDescriptionsTable;
    const catalogs = schema.internalMcpCatalogTable;
    const rows = await db
      .select({
        mcpServerId: servers.id,
        toolId: descriptions.toolId,
        description: descriptions.description,
        // With caller-specific credentials a shared install's discovery
        // identity need not be the principal making this request.
        complete: sql<boolean>`${servers.toolsDiscoveredAt} is not null and ${isNull(catalogs.enterpriseManagedConfig)} and ${isNull(catalogs.awsIamConfig)}`,
      })
      .from(servers)
      .innerJoin(catalogs, eq(catalogs.id, servers.catalogId))
      .leftJoin(
        descriptions,
        and(
          eq(servers.id, descriptions.mcpServerId),
          inArray(descriptions.toolId, [
            ...new Set(pairs.map((p) => p.toolId)),
          ]),
        ),
      )
      .where(
        inArray(servers.id, [...new Set(pairs.map((p) => p.mcpServerId))]),
      );
    for (const row of rows) {
      const snapshot = byServer.get(row.mcpServerId) ?? {
        complete: row.complete,
        descriptions: new Map<string, string | null>(),
      };
      if (row.toolId) snapshot.descriptions.set(row.toolId, row.description);
      byServer.set(row.mcpServerId, snapshot);
    }
    return byServer;
  }
}

export default McpServerToolDescriptionModel;
