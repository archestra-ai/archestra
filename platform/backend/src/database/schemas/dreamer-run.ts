import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { DreamerRunStatus } from "@/types/dreamer";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * Dreamer: one pass of the server job over the organization's records, which
 * groups their entries into insights and writes lessons and proposals.
 */
const dreamerRunsTable = pgTable(
  "dreamer_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    /**
     * The run's number in its organization, 1, 2, 3, ...: how people name a
     * run. `DreamerRunModel.create` assigns it.
     */
    seq: integer("seq").notNull(),
    /** Nulled rather than cascaded: the run outlives who started it. */
    startedByUserId: text("started_by_user_id").references(
      () => usersTable.id,
      { onDelete: "set null" },
    ),
    /** The commit of the pipeline that made the run. */
    pipelineVersion: text("pipeline_version").notNull(),
    status: text("status")
      .$type<DreamerRunStatus>()
      .notNull()
      .default("queued"),
    error: text("error"),
    /** The job's own state, so a stopped run can resume where it was. */
    state: jsonb("state").$type<Record<string, unknown>>(),
    startedAt: timestamp("started_at", { mode: "date" }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { mode: "date" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("dreamer_runs_org_seq_uidx").on(
      table.organizationId,
      table.seq,
    ),
    index("dreamer_runs_org_started_at_idx").on(
      table.organizationId,
      table.startedAt,
    ),
  ],
);

export default dreamerRunsTable;
