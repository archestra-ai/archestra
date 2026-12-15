import {
  index,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import agentsTable from "./agent";
import mcpServerTable from "./mcp-server";

/**
 * Upstream MCP skills a gateway republishes over its own `skill://` surface.
 *
 * A skill an upstream MCP server publishes (SEP-2640) is identified by the
 * installation that serves it and its upstream URI — the same identity
 * `agent_activation_skill_rules` uses for `external_mcp` — not by its
 * `mcp_catalog_skills` row: metadata refreshes replace those rows, and a
 * refresh that drops and later rediscovers a skill must not silently undo
 * an admin's choice.
 *
 * Always an explicit opt-in. Unlike Archestra's own skills, the gateway's
 * `access_all_skills` mode never publishes an upstream skill on its own, so
 * there is no exclusion counterpart: a row here is the only way an upstream
 * skill reaches a gateway's token holders.
 */
const agentMcpSkillsTable = pgTable(
  "agent_mcp_skills",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agentsTable.id, { onDelete: "cascade" }),
    mcpServerId: uuid("mcp_server_id")
      .notNull()
      .references(() => mcpServerTable.id, { onDelete: "cascade" }),
    /** The upstream server's own `skill://` URI of the skill's `SKILL.md`. */
    uri: text("uri").notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    unique().on(table.agentId, table.mcpServerId, table.uri),
    index("agent_mcp_skills_mcp_server_id_idx").on(table.mcpServerId),
  ],
);

export default agentMcpSkillsTable;
