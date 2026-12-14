import {
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import dreamerInsightsTable from "./dreamer-insight";
import dreamerRecordsTable from "./dreamer-record";
import dreamerRunsTable from "./dreamer-run";

/** Dreamer: a task or problem of a record that an insight groups. */
const dreamerInsightEntriesTable = pgTable(
  "dreamer_insight_entries",
  {
    insightId: uuid("insight_id")
      .notNull()
      .references(() => dreamerInsightsTable.id, { onDelete: "cascade" }),
    recordId: uuid("record_id")
      .notNull()
      .references(() => dreamerRecordsTable.id, { onDelete: "cascade" }),
    /** The entry's id in its record: `t0`, `p0`, ... */
    entryId: text("entry_id").notNull(),
    addedRunId: uuid("added_run_id").references(() => dreamerRunsTable.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.insightId, table.recordId, table.entryId] }),
    index("dreamer_insight_entries_record_id_idx").on(table.recordId),
  ],
);

export default dreamerInsightEntriesTable;
