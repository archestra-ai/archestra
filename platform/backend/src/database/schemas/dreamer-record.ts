import type { DreamerTriage } from "@archestra/shared/dreamer";
import { sql } from "drizzle-orm";
import {
  date,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  DreamerEntryIdFloor,
  DreamerPromptHash,
  DreamerStoredProblem,
  DreamerStoredTask,
} from "@/types/dreamer";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * Dreamer: what the Miner found in one piece of a person's uploaded session.
 * One row per piece; mining it again replaces it.
 */
const dreamerRecordsTable = pgTable(
  "dreamer_records",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    /** Whose session it was: the caller who sent it, never the body. */
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    sessionId: text("session_id").notNull(),
    repo: text("repo").notNull(),
    project: text("project").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    title: text("title").notNull(),
    promptsReviewed: integer("prompts_reviewed").notNull(),
    minerVersion: text("miner_version").notNull(),
    /** Each with an id (`t0`, `t1`, ...) that insights cite. */
    tasks: jsonb("tasks").$type<DreamerStoredTask[]>().notNull().default([]),
    /** Each with an id (`p0`, `p1`, ...) that insights cite. */
    problems: jsonb("problems")
      .$type<DreamerStoredProblem[]>()
      .notNull()
      .default([]),
    /** The piece's friction (`dreamer_core::PieceFriction`'s value). */
    friction: integer("friction").notNull(),
    /** The next free entry numbers, past every id the record ever gave. */
    entryIdFloor: jsonb("entry_id_floor")
      .$type<DreamerEntryIdFloor>()
      .notNull(),
    /**
     * Each prompt of the piece the Miner reviewed, so its tombstone covers
     * those prompts however the session is cut later.
     */
    promptHashes: text("prompt_hashes")
      .array()
      .$type<DreamerPromptHash[]>()
      .notNull(),
    /** The pre-Miner triage of the piece; null when none ran. */
    triage: jsonb("triage").$type<DreamerTriage>(),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("dreamer_records_org_user_session_uidx").on(
      table.organizationId,
      table.userId,
      table.sessionId,
    ),
    // Every cut of one session, as `dreamerSessionClassSql` names it.
    index("dreamer_records_session_class_idx").on(
      table.organizationId,
      table.userId,
      sql`regexp_replace(${table.sessionId}, '(-c[0-9]+)+$', '')`,
    ),
  ],
);

export default dreamerRecordsTable;
