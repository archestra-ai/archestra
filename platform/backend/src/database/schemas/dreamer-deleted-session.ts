import {
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * Dreamer: the sessions whose person deleted their record. Their CLI may send
 * them again; they are not stored again.
 */
const dreamerDeletedSessionsTable = pgTable(
  "dreamer_deleted_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    sessionId: text("session_id").notNull(),
    deletedAt: timestamp("deleted_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("dreamer_deleted_sessions_org_user_session_uidx").on(
      table.organizationId,
      table.userId,
      table.sessionId,
    ),
  ],
);

export default dreamerDeletedSessionsTable;
