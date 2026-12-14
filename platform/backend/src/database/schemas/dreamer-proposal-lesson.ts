import {
  index,
  pgTable,
  primaryKey,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import dreamerLessonsTable from "./dreamer-lesson";
import dreamerProposalsTable from "./dreamer-proposal";

/** Dreamer: a lesson a proposal acts on. */
const dreamerProposalLessonsTable = pgTable(
  "dreamer_proposal_lessons",
  {
    proposalId: uuid("proposal_id")
      .notNull()
      .references(() => dreamerProposalsTable.id, { onDelete: "cascade" }),
    lessonId: uuid("lesson_id")
      .notNull()
      .references(() => dreamerLessonsTable.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.proposalId, table.lessonId] }),
    index("dreamer_proposal_lessons_lesson_id_idx").on(table.lessonId),
  ],
);

export default dreamerProposalLessonsTable;
