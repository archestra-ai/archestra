import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import dreamerRunsTable from "./dreamer-run";
import organizationsTable from "./organization";

/**
 * Dreamer: a group of tasks and problems from many sessions that show the
 * same thing. An insight lives across runs: a later run adds entries to it.
 */
const dreamerInsightsTable = pgTable(
  "dreamer_insights",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    what: text("what").notNull(),
    createdRunId: uuid("created_run_id").references(() => dreamerRunsTable.id, {
      onDelete: "set null",
    }),
    /** The last run that changed the insight. */
    updatedRunId: uuid("updated_run_id").references(() => dreamerRunsTable.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [index("dreamer_insights_org_idx").on(table.organizationId)],
);

export default dreamerInsightsTable;
