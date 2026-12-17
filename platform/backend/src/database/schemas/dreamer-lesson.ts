import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type {
  DreamerLessonChangeKind,
  DreamerScope,
  DreamerSkipReason,
} from "@/types/dreamer";
import dreamerRunsTable from "./dreamer-run";
import organizationsTable from "./organization";

/** Dreamer: what a run learned from insights, and what change it calls for. */
const dreamerLessonsTable = pgTable(
  "dreamer_lessons",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    runId: uuid("run_id")
      .notNull()
      .references(() => dreamerRunsTable.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    changeKind: text("change_kind").$type<DreamerLessonChangeKind>().notNull(),
    skill: text("skill"),
    scope: text("scope").$type<DreamerScope>().notNull(),
    /** Why the lesson calls for no change, when its change kind is `none`. */
    whyNone: text("why_none"),
    /** The curator's category of `whyNone`, when it skipped the insight. */
    whyNoneCategory: text("why_none_category").$type<DreamerSkipReason>(),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index("dreamer_lessons_org_run_idx").on(table.organizationId, table.runId),
    index("dreamer_lessons_run_id_idx").on(table.runId),
  ],
);

export default dreamerLessonsTable;
