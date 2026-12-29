import { pgTable, primaryKey, timestamp, uuid } from "drizzle-orm/pg-core";
import agentsTable from "./agent";
import labelKeyTable from "./label-key";
import labelValueTable from "./label-value";

/**
 * Key/value labels attached to an agent's Slack bot, at most one value per
 * key. Slack agent bots live in one encrypted chatops config value with no row
 * of their own, so their labels are keyed by the agent the bot belongs to and
 * are removed when the bot is.
 */
const slackAgentBotLabelsTable = pgTable(
  "slack_agent_bot_labels",
  {
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agentsTable.id, { onDelete: "cascade" }),
    keyId: uuid("key_id")
      .notNull()
      .references(() => labelKeyTable.id, { onDelete: "cascade" }),
    valueId: uuid("value_id")
      .notNull()
      .references(() => labelValueTable.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.agentId, table.keyId] })],
);

export default slackAgentBotLabelsTable;
