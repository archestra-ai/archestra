import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import organizationsTable from "./organization";

export const organizationRole = pgTable(
  "organization_role",
  {
    id: text("id").primaryKey(), // Better-auth uses base62 IDs, not UUIDs
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    role: text("role").notNull(), // Immutable identifier (lowercase, no spaces) - used by better-auth
    name: text("name").notNull(), // Editable display name - shown in UI
    description: text("description"),
    permission: text("permission").notNull(),
    /**
     * A digest of the name's comparison key, written by saves that ran the
     * name check. See models/_shared/name-claim.ts.
     */
    nameKey: text("name_key"),
    /** The exact name `nameKey` was computed from. The claim counts only while this equals `name`. */
    nameKeySource: text("name_key_source"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").$onUpdate(
      () => /* @__PURE__ */ new Date(),
    ),
  },
  (table) => [
    /**
     * Unique constraint ensures:
     * - One role per (organizationId, role) combination
     */
    unique().on(table.organizationId, table.role),
    // Two saves that both ran the name check cannot both hold one name.
    uniqueIndex("organization_role_name_key_uidx")
      .on(table.organizationId, table.nameKey)
      .where(sql`${table.nameKeySource} = ${table.name}`),
  ],
);
