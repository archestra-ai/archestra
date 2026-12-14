import {
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import dreamerLessonsTable from "./dreamer-lesson";
import dreamerRecordsTable from "./dreamer-record";

/** Dreamer: a task or problem of a record that a lesson cites directly. */
const dreamerLessonEntriesTable = pgTable(
  "dreamer_lesson_entries",
  {
    lessonId: uuid("lesson_id")
      .notNull()
      .references(() => dreamerLessonsTable.id, { onDelete: "cascade" }),
    recordId: uuid("record_id")
      .notNull()
      .references(() => dreamerRecordsTable.id, { onDelete: "cascade" }),
    /** The entry's id in its record: `t0`, `p0`, ... */
    entryId: text("entry_id").notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.lessonId, table.recordId, table.entryId] }),
    index("dreamer_lesson_entries_record_id_idx").on(table.recordId),
  ],
);

export default dreamerLessonEntriesTable;
