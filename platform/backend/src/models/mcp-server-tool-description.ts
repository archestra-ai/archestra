import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import db, { schema, type Transaction } from "@/database";
import { slugifyMcpServerNameSql } from "@/database/utils/slug-sql";

/**
 * Tool descriptions as each MCP server installation reported them. See the
 * `mcp_server_tool_descriptions` schema for why the shared `tools` row is not
 * enough.
 */
class McpServerToolDescriptionModel {
  private static readonly MAX_PROTECTED_FAILURES = 3;

  /** Installations eligible for background discovery, including retries. */
  static canDiscover() {
    const servers = schema.mcpServersTable;
    return and(
      isNull(servers.oauthRefreshError),
      or(
        eq(servers.serverType, "remote"),
        and(
          inArray(servers.serverType, ["local", "desktop_mcp"]),
          eq(servers.localInstallationStatus, "success"),
        ),
      ),
    );
  }

  /** Allow transient failures during upgrade. Once three discovery attempts
   * have failed, only positive evidence of membership protects a tool.
   * This never stops retries or expires an existing complete snapshot.
   */
  static protectsUnknownTools() {
    const servers = schema.mcpServersTable;
    return and(
      isNull(servers.toolsDiscoveredAt),
      McpServerToolDescriptionModel.canDiscover(),
      lt(
        servers.toolDiscoveryFailures,
        McpServerToolDescriptionModel.MAX_PROTECTED_FAILURES,
      ),
    );
  }

  static async recordDiscoveryFailure(
    server: Pick<
      typeof schema.mcpServersTable.$inferSelect,
      "id" | "secretId" | "catalogId"
    >,
  ) {
    const servers = schema.mcpServersTable;
    await db
      .update(servers)
      .set({
        toolDiscoveryFailures: sql`${servers.toolDiscoveryFailures} + 1`,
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
          McpServerToolDescriptionModel.protectsUnknownTools(),
        ),
      );
  }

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
    > & { toolsRefreshRequestId?: string | null },
    backfill: boolean,
  ) {
    const catalogs = schema.internalMcpCatalogTable;
    const servers = schema.mcpServersTable;
    // Prefix allocation may rename every non-app catalog sharing the slug.
    // Lock that whole group in stable order before taking an install lock,
    // so two personal copies can't each hold a row the other needs.
    const source = alias(catalogs, "source_catalog");
    const slug = tx
      .select({ slug: slugifyMcpServerNameSql(source.name) })
      .from(source)
      .where(eq(source.id, server.catalogId));
    await tx
      .select({ id: catalogs.id })
      .from(catalogs)
      .where(
        and(
          isNull(catalogs.deletedAt),
          ne(catalogs.serverType, "app"),
          eq(slugifyMcpServerNameSql(catalogs.name), slug),
        ),
      )
      .orderBy(asc(catalogs.id))
      .for("update");
    // Discard discovery that raced with a credential swap or uninstall, and
    // don't let a slow backfill overwrite a completed refresh.
    // Each addition replaces the request id. Discovery already in flight
    // must never acknowledge a later request it could not have observed.
    const request = server.toolsRefreshRequestId;
    const [updated] = await tx
      .update(servers)
      .set({
        toolsDiscoveredAt: new Date(),
        toolDiscoveryFailures: 0,
        toolsRefreshRequestId: request
          ? sql`nullif(${servers.toolsRefreshRequestId}, ${request}::uuid)`
          : undefined,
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
          backfill
            ? request
              ? eq(servers.toolsRefreshRequestId, request)
              : and(
                  isNull(servers.toolsDiscoveredAt),
                  isNull(servers.toolsRefreshRequestId),
                )
            : undefined,
        ),
      )
      .returning({ id: servers.id });
    return Boolean(updated);
  }

  /** Coalesce catalog additions into one retryable backfill per sibling.
   * Clearing the discovery marker instead would expose other accounts' tools.
   */
  static async requestSiblingRefresh(
    tx: Transaction,
    catalogId: string,
    serverId: string,
  ) {
    const servers = schema.mcpServersTable;
    await tx
      .update(servers)
      .set({
        toolsRefreshRequestId: sql`gen_random_uuid()`,
        updatedAt: sql`${servers.updatedAt}`,
      })
      .where(
        and(
          eq(servers.catalogId, catalogId),
          ne(servers.id, serverId),
          isNull(servers.deletedAt),
          // Initial discovery is already queued. Do not invalidate another
          // worker's first backfill when both discover the same new tool.
          isNotNull(servers.toolsDiscoveredAt),
        ),
      );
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
