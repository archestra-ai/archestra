import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import type {
  DreamerPromptHash,
  DreamerTombstoneReason,
} from "@/types/dreamer";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * Dreamer: a piece of a person's session that is never evidence again. A
 * trigger on `dreamer_records` adds one for a deleted record the deleting
 * transaction has not accounted for (`dreamer.accounted`, which the evidence
 * boundary sets around its own deletes).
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
     * Each prompt withdrawn, so a piece cut anew from the session that holds
     * one of them is never reviewed; null when they are unknown, which
     * withdraws the whole session from the Miner.
     */
    promptHashes: text("prompt_hashes").array().$type<DreamerPromptHash[]>(),
    /**
     * The piece itself was taken back (its owner deleted it, the Miner found
     * it private): its key withdraws it whatever its prompts hash to later.
     * False for one only a sibling's withdrawal gave it, which withdraws by
     * shared prompts alone.
     */
    direct: boolean("direct").notNull().default(false),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [table.organizationId, table.userId, table.pieceKey],
    }),
    // Every cut of one session, as `dreamerSessionClassSql` names it.
    index("dreamer_tombstones_session_class_idx").on(
      table.organizationId,
      table.userId,
      sql`regexp_replace(${table.pieceKey}, '(-c[0-9]+)+$', '')`,
    ),
  ],
);

export default dreamerTombstonesTable;
