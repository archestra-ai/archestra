import {
  index,
  pgTable,
  primaryKey,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import dreamerInsightsTable from "./dreamer-insight";
import dreamerLessonsTable from "./dreamer-lesson";

/** Dreamer: an insight a lesson was learned from. */
const dreamerLessonInsightsTable = pgTable(
  "dreamer_lesson_insights",
  {
    lessonId: uuid("lesson_id")
      .notNull()
      .references(() => dreamerLessonsTable.id, { onDelete: "cascade" }),
    insightId: uuid("insight_id")
      .notNull()
      .references(() => dreamerInsightsTable.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.lessonId, table.insightId] }),
    index("dreamer_lesson_insights_insight_id_idx").on(table.insightId),
  ],
);

export default dreamerLessonInsightsTable;
