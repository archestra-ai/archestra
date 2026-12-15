import {
  index,
  pgTable,
  primaryKey,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import environmentsTable from "./environment";
import internalMcpCatalogTable from "./internal-mcp-catalog";

/**
 * Additional environments an MCP server is shared with. The server keeps one
 * home environment (`internal_mcp_catalog.environment_id`), which governs its
 * deployment, network egress, configuration rules and installs. A row here
 * lets agents, MCP gateways and apps in `environment_id` see and use the
 * server's tools as well. No rows is the default: the server is usable from
 * its home environment alone.
 *
 * The org Default environment has no `environments` row, so it cannot be a
 * share target. That is deliberate: apps in every environment may draw on
 * Default's tools, so a share into Default would reach environments nobody
 * selected. A server that Default and another environment both need is homed
 * in Default and shared with the other.
 *
 * ON DELETE CASCADE on both sides: deleting the server or the environment
 * removes the share.
 */
const internalMcpCatalogSharedEnvironmentTable = pgTable(
  "internal_mcp_catalog_shared_environment",
  {
    catalogId: uuid("catalog_id")
      .notNull()
      .references(() => internalMcpCatalogTable.id, { onDelete: "cascade" }),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environmentsTable.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.catalogId, table.environmentId] }),
    // the environment-visibility predicates probe by environment_id.
    index("internal_mcp_catalog_shared_environment_environment_id_idx").on(
      table.environmentId,
    ),
  ],
);

export default internalMcpCatalogSharedEnvironmentTable;
