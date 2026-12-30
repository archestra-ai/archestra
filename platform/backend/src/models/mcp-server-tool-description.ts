import {
  and,
  eq,
  exists,
  gte,
  inArray,
  isNull,
  ne,
  not,
  notExists,
  notInArray,
  sql,
} from "drizzle-orm";
import db, { schema } from "@/database";
import { notDeleted } from "@/database/schemas/soft-deletable-table";

/**
 * Tool descriptions as each MCP server installation reported them. See the
 * `mcp_server_tool_descriptions` schema for why the shared `tools` row is not
 * enough. The rows of an installation are also the tools it listed when it was
 * last asked, see {@link lacksTool}.
 */
class McpServerToolDescriptionModel {
  /**
   * Replace an installation's recorded descriptions with the ones from its
   * latest `tools/list`. Tools it no longer reports are forgotten.
   */
  static async replaceForServer(params: {
    mcpServerId: string;
    descriptions: Array<{ toolId: string; description: string | null }>;
  }): Promise<void> {
    const { mcpServerId, descriptions } = params;
    const toolIds = descriptions.map((entry) => entry.toolId);
    await db.transaction(async (tx) => {
      await tx
        .delete(schema.mcpServerToolDescriptionsTable)
        .where(
          and(
            eq(schema.mcpServerToolDescriptionsTable.mcpServerId, mcpServerId),
            toolIds.length > 0
              ? notInArray(
                  schema.mcpServerToolDescriptionsTable.toolId,
                  toolIds,
                )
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
            // The database's clock, as `tools.created_at`: the two are compared.
            updatedAt: sql`now()`,
          },
        });
    });
  }

  /**
   * The subset of `toolIds` for which at least one installation reported a
   * description that differs from the shared `tools` row. Only these tools
   * need a per-caller description; for every other tool the shared row
   * already says what each installation says.
   */
  static async findToolIdsWithDivergentDescriptions(
    toolIds: string[],
  ): Promise<Set<string>> {
    if (toolIds.length === 0) {
      return new Set();
    }
    const rows = await db
      .selectDistinct({ toolId: schema.mcpServerToolDescriptionsTable.toolId })
      .from(schema.mcpServerToolDescriptionsTable)
      .innerJoin(
        schema.toolsTable,
        eq(schema.toolsTable.id, schema.mcpServerToolDescriptionsTable.toolId),
      )
      .where(
        and(
          inArray(schema.mcpServerToolDescriptionsTable.toolId, toolIds),
          sql`${schema.mcpServerToolDescriptionsTable.description} is distinct from ${schema.toolsTable.description}`,
        ),
      );
    return new Set(rows.map((row) => row.toolId));
  }

  /**
   * Forget that an installation listed `toolIds`, and return the ones that
   * another active installation of their catalog item still lists, or may list
   * because it was not asked since the tool was found.
   *
   * Forgetting comes first, so when several installations drop a tool at the
   * same time, the last of them sees that nobody lists it.
   */
  static async withdrawTools(params: {
    mcpServerId: string;
    toolIds: string[];
  }): Promise<Set<string>> {
    const { mcpServerId, toolIds } = params;
    if (toolIds.length === 0) {
      return new Set();
    }
    await db
      .delete(schema.mcpServerToolDescriptionsTable)
      .where(
        and(
          eq(schema.mcpServerToolDescriptionsTable.mcpServerId, mcpServerId),
          inArray(schema.mcpServerToolDescriptionsTable.toolId, toolIds),
        ),
      );
    const rows = await db
      .selectDistinct({ toolId: schema.toolsTable.id })
      .from(schema.toolsTable)
      .innerJoin(
        schema.mcpServersTable,
        eq(schema.mcpServersTable.catalogId, schema.toolsTable.catalogId),
      )
      .where(
        and(
          inArray(schema.toolsTable.id, toolIds),
          ne(schema.mcpServersTable.id, mcpServerId),
          notDeleted(schema.mcpServersTable),
          not(lacksTool()),
        ),
      );
    return new Set(rows.map((row) => row.toolId));
  }

  /**
   * The installations that are known not to offer a tool their catalog item
   * has, as tool id -> installation ids. Tools every installation offers are
   * absent.
   *
   * Leaves out enterprise-managed catalog items: each caller signs in to those
   * with a credential of their own, so what the installation listed does not
   * say what the caller has.
   */
  static async findInstallsLackingTools(
    toolIds: string[],
  ): Promise<Map<string, Set<string>>> {
    const lacking = new Map<string, Set<string>>();
    if (toolIds.length === 0) {
      return lacking;
    }
    const rows = await db
      .select({
        toolId: schema.toolsTable.id,
        mcpServerId: schema.mcpServersTable.id,
      })
      .from(schema.toolsTable)
      .innerJoin(
        schema.internalMcpCatalogTable,
        eq(schema.internalMcpCatalogTable.id, schema.toolsTable.catalogId),
      )
      .innerJoin(
        schema.mcpServersTable,
        eq(schema.mcpServersTable.catalogId, schema.toolsTable.catalogId),
      )
      .where(
        and(
          inArray(schema.toolsTable.id, toolIds),
          isNull(schema.internalMcpCatalogTable.enterpriseManagedConfig),
          notDeleted(schema.mcpServersTable),
          lacksTool(),
        ),
      );
    for (const row of rows) {
      const installs = lacking.get(row.toolId) ?? new Set();
      installs.add(row.mcpServerId);
      lacking.set(row.toolId, installs);
    }
    return lacking;
  }

  /**
   * Recorded descriptions for the given (installation, tool) pairs, as
   * installation id -> tool id -> description. Pairs with no recorded
   * description are absent.
   */
  static async findForPairs(
    pairs: Array<{ mcpServerId: string; toolId: string }>,
  ): Promise<Map<string, Map<string, string | null>>> {
    const byServer = new Map<string, Map<string, string | null>>();
    if (pairs.length === 0) {
      return byServer;
    }
    const wanted = new Set(
      pairs.map((pair) => `${pair.mcpServerId}:${pair.toolId}`),
    );
    const rows = await db
      .select({
        mcpServerId: schema.mcpServerToolDescriptionsTable.mcpServerId,
        toolId: schema.mcpServerToolDescriptionsTable.toolId,
        description: schema.mcpServerToolDescriptionsTable.description,
      })
      .from(schema.mcpServerToolDescriptionsTable)
      .where(
        and(
          inArray(schema.mcpServerToolDescriptionsTable.mcpServerId, [
            ...new Set(pairs.map((pair) => pair.mcpServerId)),
          ]),
          inArray(schema.mcpServerToolDescriptionsTable.toolId, [
            ...new Set(pairs.map((pair) => pair.toolId)),
          ]),
        ),
      );
    for (const row of rows) {
      if (!wanted.has(`${row.mcpServerId}:${row.toolId}`)) continue;
      const forServer = byServer.get(row.mcpServerId) ?? new Map();
      forServer.set(row.toolId, row.description);
      byServer.set(row.mcpServerId, forServer);
    }
    return byServer;
  }
}

export default McpServerToolDescriptionModel;

// ===== Internal helpers =====

/**
 * Whether the installation in `mcp_server` is known not to offer the tool in
 * `tools`: it was asked for its list after the tool was found, and did not
 * report it. An installation that was not asked since is not known to lack the
 * tool, because the server may have added it for everyone.
 */
function lacksTool() {
  const reported = schema.mcpServerToolDescriptionsTable;
  const byInstall = eq(reported.mcpServerId, schema.mcpServersTable.id);
  const lacks = and(
    notExists(
      db
        .select({ one: sql`1` })
        .from(reported)
        .where(and(byInstall, eq(reported.toolId, schema.toolsTable.id))),
    ),
    exists(
      db
        .select({ one: sql`1` })
        .from(reported)
        .where(
          and(byInstall, gte(reported.updatedAt, schema.toolsTable.createdAt)),
        ),
    ),
  );
  return sql`(${lacks})`;
}
