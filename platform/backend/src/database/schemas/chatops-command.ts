import {
  index,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import agentsTable from "./agent";
import chatopsChannelBindingsTable from "./chatops-channel-binding";
import skillsTable from "./skill";

/**
 * A command people type after mentioning an agent's bot in Slack or MS Teams
 * ("@agent review <PR URL>"), mapped to the skill that carries it out.
 *
 * A command belongs to one agent. With no channel it is one of the agent's
 * defaults, offered wherever the agent answers; with a channel it exists only
 * there and replaces a default of the same name.
 *
 * `nullsNotDistinct` keeps a name unique among an agent's defaults too.
 */
const chatopsCommandsTable = pgTable(
  "chatops_commands",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agentsTable.id, { onDelete: "cascade" }),
    /** The one channel the command is offered in; null for an agent default. */
    channelBindingId: uuid("channel_binding_id").references(
      () => chatopsChannelBindingsTable.id,
      { onDelete: "cascade" },
    ),
    /** The word typed after the mention, lower case (see ChatOpsCommandNameSchema). */
    name: varchar("name", { length: 32 }).notNull(),
    skillId: uuid("skill_id")
      .notNull()
      .references(() => skillsTable.id, { onDelete: "cascade" }),
    /** Shown by `help`; the skill's own description when null. */
    description: text("description"),
    /** What to type after the name, shown by `help` (e.g. "<PR URL>"). */
    argumentHint: varchar("argument_hint", { length: 128 }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    unique("chatops_commands_agent_channel_name_uq")
      .on(table.agentId, table.channelBindingId, table.name)
      .nullsNotDistinct(),
    index("chatops_commands_organization_id_idx").on(table.organizationId),
    index("chatops_commands_channel_binding_id_idx").on(table.channelBindingId),
    index("chatops_commands_skill_id_idx").on(table.skillId),
  ],
);

export default chatopsCommandsTable;
