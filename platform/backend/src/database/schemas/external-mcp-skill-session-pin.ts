import {
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { McpSkillResource } from "@/types/mcp-skill";
import mcpServerTable from "./mcp-server";

/**
 * The version of an MCP-served Skill one session works with.
 *
 * An MCP server may change a Skill at any time. The first time a session
 * loads a Skill, the digests of its SKILL.md and of every file it lists are
 * written here; every later read in that session must return those bytes. The
 * pin records digests, not content, so a changed Skill is refused in the
 * session rather than served in its old form.
 *
 * The key names the organization, agent and principal as well as the session:
 * a session ID is chosen by the caller, so two callers that pick the same one
 * must not share a pin.
 */
const externalMcpSkillSessionPinsTable = pgTable(
  "external_mcp_skill_session_pins",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    /** The user the session acts for, or the fixed word for none. */
    principal: text("principal").notNull(),
    sessionKey: text("session_key").notNull(),
    mcpServerId: uuid("mcp_server_id")
      .notNull()
      .references(() => mcpServerTable.id, { onDelete: "cascade" }),
    uri: text("uri").notNull(),
    /** `sha256:` digest of the SKILL.md bytes. */
    manifestDigest: text("manifest_digest").notNull(),
    /** Every resource the Skill listed when pinned, the manifest included. */
    resources: jsonb("resources").$type<McpSkillResource[]>().notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("external_skill_session_pins_key_uidx").on(
      table.organizationId,
      table.agentId,
      table.principal,
      table.sessionKey,
      table.mcpServerId,
      table.uri,
    ),
  ],
);

export default externalMcpSkillSessionPinsTable;
