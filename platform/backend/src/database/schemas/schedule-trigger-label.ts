import { pgTable, primaryKey, timestamp, uuid } from "drizzle-orm/pg-core";
import labelKeyTable from "./label-key";
import labelValueTable from "./label-value";
import scheduleTriggersTable from "./schedule-trigger";

/**
 * Key/value labels attached to schedule triggers, at most one value per key.
 * They carry the lock for objects managed as code.
 */
const scheduleTriggerLabelsTable = pgTable(
  "schedule_trigger_labels",
  {
    scheduleTriggerId: uuid("schedule_trigger_id")
      .notNull()
      .references(() => scheduleTriggersTable.id, { onDelete: "cascade" }),
    keyId: uuid("key_id")
      .notNull()
      .references(() => labelKeyTable.id, { onDelete: "cascade" }),
    valueId: uuid("value_id")
      .notNull()
      .references(() => labelValueTable.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.scheduleTriggerId, table.keyId] })],
);

export default scheduleTriggerLabelsTable;
