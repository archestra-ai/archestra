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
 * Dreamer: what a person's CLI found in one of their Claude Code sessions.
 * One row per session of a person; sending the session again replaces it.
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
    /** Each with an id (`t0`, `t1`, ...) that insights and lessons cite. */
    tasks: jsonb("tasks").$type<DreamerStoredTask[]>().notNull().default([]),
    /** Each with an id (`p0`, `p1`, ...) that insights and lessons cite. */
    problems: jsonb("problems")
      .$type<DreamerStoredProblem[]>()
      .notNull()
      .default([]),
    /**
     * The piece's friction (`dreamer_core::PieceFriction`'s value); null for
     * records mined before it was kept.
     * Each entry's content hash lives in its `tasks`/`problems` element.
     */
    friction: integer("friction"),
    /** Null for records written before it was kept. */
    entryIdFloor: jsonb("entry_id_floor").$type<DreamerEntryIdFloor>(),
    /**
     * Each prompt of the piece the Miner reviewed, so its tombstone covers
     * those prompts however the session is cut later; null for a CLI's
     * record or one written before they were kept.
     */
    promptHashes: text("prompt_hashes").array().$type<DreamerPromptHash[]>(),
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
