import { pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import type { DreamerTombstoneReason } from "@/types/dreamer";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * Dreamer: a piece of a person's session that is never evidence again. A
 * trigger on `dreamer_records` adds one for every deleted record, unless the
 * deleting transaction sets `dreamer.supersede` to `on` (a re-mine replacing
 * the record).
 */
const dreamerTombstonesTable = pgTable(
  "dreamer_tombstones",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    /** The record's `sessionId`: the piece's id. */
    pieceKey: text("piece_key").notNull(),
    reason: text("reason").$type<DreamerTombstoneReason>().notNull(),
    /**
     * The SHA-256 of each prompt the piece had (its record's), so a piece cut
     * anew from the session that holds one of them is never reviewed; null
     * when they are unknown.
     */
    promptHashes: text("prompt_hashes").array(),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [table.organizationId, table.userId, table.pieceKey],
    }),
  ],
);

export default dreamerTombstonesTable;
