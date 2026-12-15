import {
  bigint,
  customType,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import codingSessionsTable from "./coding-session";

const bytea = customType<{ data: Buffer; driverParam: Buffer }>({
  dataType() {
    return "bytea";
  },
});

/**
 * One file of an uploaded coding session: the transcript, or a file beside it
 * (a subagent's transcript, a saved tool result). A new upload of the same
 * path replaces the row's bytes.
 */
const codingSessionFilesTable = pgTable(
  "coding_session_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    codingSessionId: uuid("coding_session_id")
      .notNull()
      .references(() => codingSessionsTable.id, { onDelete: "cascade" }),
    /** Relative to the client's project folder: `<id>.jsonl`, `<id>/subagents/...`. */
    path: text("path").notNull(),
    /** The size of the file, not of the stored gzip. */
    size: bigint("size", { mode: "number" }).notNull(),
    /** The SHA-256 of the file, in hex. */
    sha256: text("sha256").notNull(),
    /** The file, gzipped. */
    data: bytea("data").notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("coding_session_files_session_path_uidx").on(
      table.codingSessionId,
      table.path,
    ),
  ],
);

export default codingSessionFilesTable;
