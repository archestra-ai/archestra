// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { pgTable, text, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import type { LogArchiveRunStatus } from "@/types/log-archive.ee";
import blobProvidersTable from "./blob-provider";
import organizationsTable from "./organization";

/**
 * An organization's log archive: which blob provider old LLM and MCP log
 * content moves to, and how far the periodic archive
 * (log-archive/archive.ee.ts) has got. How old content must be is
 * deployment-wide (`ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS`). The archive runs for
 * an organization only with both set: no row, or no provider, leaves its logs
 * where they are.
 */
const logArchiveTable = pgTable("log_archive", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizationsTable.id, { onDelete: "cascade" }),
  // NO ACTION, not cascade or set null: a provider the archive writes to is
  // moved first (the blob provider delete dialog does that), never silently
  // dropped. Unlike RESTRICT it is checked at the end of the statement, so
  // deleting the organization, which cascades to both rows, still works.
  blobProviderId: uuid("blob_provider_id").references(
    () => blobProvidersTable.id,
    { onDelete: "no action" },
  ),
  /**
   * Keyset cursors (created_at, id), ascending, so each run picks up where
   * the last stopped instead of rescanning archived rows. created_at is kept
   * as the driver's text: the columns have no time zone, and a JS Date drops
   * microseconds.
   */
  interactionsCursorCreatedAt: text("interactions_cursor_created_at"),
  interactionsCursorId: uuid("interactions_cursor_id"),
  mcpToolCallsCursorCreatedAt: text("mcp_tool_calls_cursor_created_at"),
  mcpToolCallsCursorId: uuid("mcp_tool_calls_cursor_id"),
  lastRunAt: timestamp("last_run_at", { mode: "date" }),
  lastRunStatus: varchar("last_run_status").$type<LogArchiveRunStatus>(),
  lastRunError: text("last_run_error"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export default logArchiveTable;
