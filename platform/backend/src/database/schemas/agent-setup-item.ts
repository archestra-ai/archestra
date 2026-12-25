import {
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  AgentSetupItemKind,
  AgentSetupItemScope,
} from "@/types/session-upload";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * A rule file or a skill of a person's coding agents, as their `archestra`
 * program last uploaded it with their sessions. One row per file of a
 * person; each upload replaces the person's set.
 */
const agentSetupItemsTable = pgTable(
  "agent_setup_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    kind: text("kind").$type<AgentSetupItemKind>().notNull(),
    /** Where the file is on the person's computer, from `~`. */
    path: text("path").notNull(),
    /** Which file it is and whom it is for: `demo: AGENTS.md (shared with the team)`. */
    label: text("label").notNull(),
    /** The skill's name; "" for a rule file. */
    name: text("name").notNull(),
    scope: jsonb("scope").$type<AgentSetupItemScope>().notNull(),
    /** The description in a skill's front matter; "" for a rule file. */
    description: text("description").notNull(),
    sha256: text("sha256").notNull(),
    text: text("text").notNull(),
    /**
     * When the file last changed on the person's computer, read with its
     * text; null when the upload carried none. Tells the Curator that the
     * person edited it after the sessions it would cite.
     */
    deviceMtime: timestamp("device_mtime", { mode: "date" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("agent_setup_items_org_user_path_uidx").on(
      table.organizationId,
      table.userId,
      table.path,
    ),
  ],
);

export default agentSetupItemsTable;
