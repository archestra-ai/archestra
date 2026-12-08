// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { bigint, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import blobProvidersTable from "./blob-provider";
import organizationsTable from "./organization";

/**
 * How many rows' content the log archive has written to each blob provider.
 * Archived rows point at their provider from inside the row's content
 * columns, which no index can count, so the archive keeps the tally here: the
 * blob provider delete dialog says what would stop opening.
 */
const logArchiveLocationsTable = pgTable("log_archive_locations", {
  blobProviderId: uuid("blob_provider_id")
    .primaryKey()
    .references(() => blobProvidersTable.id, { onDelete: "cascade" }),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organizationsTable.id, { onDelete: "cascade" }),
  interactions: bigint("interactions", { mode: "number" }).notNull().default(0),
  mcpToolCalls: bigint("mcp_tool_calls", { mode: "number" })
    .notNull()
    .default(0),
  updatedAt: timestamp("updated_at", { mode: "date" })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export default logArchiveLocationsTable;
