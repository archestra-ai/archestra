import {
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import type {
  MyAiHarness,
  MyAiPlatform,
  MyAiReportedServer,
  MyAiStoredSkill,
} from "@/types/my-ai";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * The MCP servers and skills a person's `archestra` program found in the
 * coding harnesses on their computer, as it last reported them. One row per
 * person (a person has one computer signed in); each report replaces it.
 * The My AI page merges and annotates the entries when it reads them.
 */
const myAiInventoriesTable = pgTable(
  "my_ai_inventories",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    /** The computer's hostname, as the program reported it. */
    hostname: text("hostname").notNull(),
    platform: text("platform").$type<MyAiPlatform>().notNull(),
    /** Each harness found, with its version. */
    harnesses: jsonb("harnesses").$type<MyAiHarness[]>().notNull(),
    /** The MCP servers as reported: key names only, never a secret value. */
    mcpServers: jsonb("mcp_servers").$type<MyAiReportedServer[]>().notNull(),
    /**
     * The skills as reported, without their text, each with what became of
     * it in the skill marketplace.
     */
    skills: jsonb("skills").$type<MyAiStoredSkill[]>().notNull(),
    reportedAt: timestamp("reported_at", { mode: "date" }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [primaryKey({ columns: [table.organizationId, table.userId] })],
);

export default myAiInventoriesTable;
