import type {
  NocturneRunStage,
  NocturneRunStatus,
} from "@archestra/shared/nocturne";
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
import type { NocturneStageTokens } from "@/types/nocturne";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * Nocturne: one pass of the server job over the organization's records, which
 * groups their entries into insights and writes proposals.
 */
const nocturneRunsTable = pgTable(
  "dreamer_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    /**
     * The run's number in its organization, 1, 2, 3, ...: how people name a
     * run. `NocturneRunModel.create` assigns it.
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
      .$type<NocturneRunStatus>()
      .notNull()
      .default("queued"),
    error: text("error"),
    /** The run reads only each person's this many newest sessions; null for all. */
    sessionsLimit: integer("sessions_limit"),
    /** How many uploaded sessions the run took; null until it chose them. */
    sessions: integer("sessions"),
    /** How many of those sessions the Miner went through so far. */
    sessionsMined: integer("sessions_mined").notNull().default(0),
    /** The step the run is at: `miner`, `grouper` or `curator`; null before all. */
    stage: text("stage").$type<NocturneRunStage>(),
    /** How many model calls the run made so far. */
    callsDone: integer("calls_done").notNull().default(0),
    /** The job's own state, so a stopped run can resume where it was. */
    state: jsonb("state").$type<Record<string, unknown>>(),
    /**
     * The worker that owns the run: each checkpoint and the final publication
     * write only while it still matches.
     */
    claimToken: text("claim_token"),
    /** Of the sessions the run took, how many the Miner finished, skipped and failed on. */
    sessionsSucceeded: integer("sessions_succeeded"),
    sessionsSkipped: integer("sessions_skipped"),
    sessionsFailed: integer("sessions_failed"),
    stageTokens: jsonb("stage_tokens").$type<NocturneStageTokens>(),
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

export default nocturneRunsTable;
