import { pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * Nocturne: one person's own steering for the Curator of their personal
 * scope, read as data from the next run on. Never read for a repository.
 */
const nocturneUserSettingsTable = pgTable(
  "dreamer_user_settings",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    instructions: text("instructions"),
    /** First upload in this organization, even after file replacement or run cleanup. */
    firstTranscriptAt: timestamp("first_transcript_at", { mode: "date" }),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [primaryKey({ columns: [table.organizationId, table.userId] })],
);

export default nocturneUserSettingsTable;
