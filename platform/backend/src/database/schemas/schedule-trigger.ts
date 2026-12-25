import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import agentsTable from "./agent";
import projectsTable from "./project";
import serviceAccountsTable from "./service-account";
import usersTable from "./user";

const scheduleTriggersTable = pgTable(
  "schedule_triggers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull(),
    name: text("name").notNull(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agentsTable.id, { onDelete: "cascade" }),
    /**
     * Owning project (projects feature). Required at the API layer when the
     * projects flag is on; null for legacy/flag-off triggers. CASCADE on
     * project delete: the project's scheduled tasks (and their runs) go with
     * it, rather than surviving as unscoped triggers that keep firing but no
     * longer surface in any project once the projects flag is on.
     */
    projectId: uuid("project_id").references(() => projectsTable.id, {
      onDelete: "cascade",
    }),
    messageTemplate: text("message_template").notNull(),
    cronExpression: text("cron_expression").notNull(),
    timezone: text("timezone").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    /** The actor when the trigger runs as a person. */
    actingUserId: text("actor_user_id").references(() => usersTable.id, {
      onDelete: "cascade",
    }),
    /** The actor when the trigger runs as a service account. */
    actingServiceAccountId: uuid("actor_service_account_id").references(
      () => serviceAccountsTable.id,
      { onDelete: "cascade" },
    ),
    /**
     * Who the trigger runs as, as a principal id: the user's id, or
     * `service-account:<id>`. Computed from the two columns below; write
     * those two, never this one.
     */
    actorUserId: text("actor_id")
      .notNull()
      .generatedAlwaysAs(
        sql`coalesce(actor_user_id, 'service-account:' || actor_service_account_id::text)`,
      ),
    lastExecutedAt: timestamp("last_executed_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("schedule_triggers_agent_id_idx").on(table.agentId),
    index("schedule_triggers_project_id_idx").on(table.projectId),
    index("schedule_triggers_actor_user_id_idx").on(table.actorUserId),
    index("schedule_triggers_enabled_last_executed_at_idx").on(
      table.enabled,
      table.lastExecutedAt,
    ),
    check(
      "schedule_triggers_one_actor_check",
      sql`num_nonnulls(${table.actingUserId}, ${table.actingServiceAccountId}) = 1`,
    ),
  ],
);

export default scheduleTriggersTable;
