import {
  boolean,
  customType,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import agentsTable from "./agent";
import conversationsTable from "./conversation";
import organizationsTable from "./organization";

const bytea = customType<{ data: Buffer; driverParam: Buffer }>({
  dataType: () => "bytea",
});

export const openappaYellsTable = pgTable(
  "openappa_yells",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    callerId: text("caller_id").notNull(),
    agentId: uuid("agent_id").references(() => agentsTable.id, {
      onDelete: "set null",
    }),
    sessionId: text("session_id").notNull(),
    toolCallId: text("tool_call_id").notNull(),
    archive: bytea("archive"),
    message: text("message").notNull(),
    withTrajectory: boolean("with_trajectory").notNull(),
    // Unused columns an earlier release wrote: nothing reads or writes them,
    // and a later migration drops them.
    unusedFlag: boolean("superyell").notNull().default(false),
    unusedKind: text("kind").notNull().default("agent"),
    unusedCount: integer("count").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    reportedAt: timestamp("reported_at", { withTimezone: true }),
    reportFailed: boolean("report_failed").notNull().default(false),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: text("resolved_by"),
    conversationId: uuid("conversation_id").references(
      () => conversationsTable.id,
      { onDelete: "set null" },
    ),
  },
  (table) => [
    uniqueIndex("openappa_yells_call_idx").on(
      table.organizationId,
      table.callerId,
      table.sessionId,
      table.toolCallId,
    ),
    index("openappa_yells_status_idx").on(
      table.organizationId,
      table.resolvedAt,
      table.createdAt,
      table.id,
    ),
    index("openappa_yells_conversation_id_idx").on(table.conversationId),
    index("openappa_yells_agent_id_idx").on(table.agentId),
  ],
);
