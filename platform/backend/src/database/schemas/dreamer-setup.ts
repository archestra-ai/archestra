import {
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { DreamerAgentSetup } from "@/types/dreamer";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * Dreamer: the rule files and skills of a person's coding agents, as their CLI
 * last sent them. The dreamer job proposes changes to them. One row per
 * person; sending it again replaces it.
 */
const dreamerSetupsTable = pgTable(
  "dreamer_setups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    /** Whose setup it is: the caller who sent it, never the body. */
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    setup: jsonb("setup").$type<DreamerAgentSetup>().notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("dreamer_setups_org_user_uidx").on(
      table.organizationId,
      table.userId,
    ),
  ],
);

export default dreamerSetupsTable;
