import {
  index,
  pgTable,
  primaryKey,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import a2aTaskTable from "./a2a-task";
import filesTable from "./file";

/**
 * Files an A2A task's run produced (`save_file`, `download_file`,
 * `copy_file`), so the task can deliver them as file parts of its response
 * artifact (A2A v1.0 §3.7). Recorded as each tool call lands rather than read
 * back from the run's message, so files written before an approval interrupt
 * still reach the artifact the resumed run seals.
 *
 * The row is also the authorization link for the artifact's download URL: a
 * caller who may read the task may download exactly the files listed here.
 * Deleting the task or the file removes the row.
 */
const a2aTaskFilesTable = pgTable(
  "a2a_task_files",
  {
    taskId: uuid("task_id")
      .notNull()
      .references(() => a2aTaskTable.id, { onDelete: "cascade" }),
    fileId: uuid("file_id")
      .notNull()
      .references(() => filesTable.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.taskId, table.fileId] }),
    index("a2a_task_files_file_id_idx").on(table.fileId),
  ],
);

export default a2aTaskFilesTable;
