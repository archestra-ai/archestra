import type {
  DreamerCuratorHostResult,
  DreamerCuratorTurnInput,
  DreamerCuratorTurnOutput,
  DreamerCuratorTurnPurpose,
} from "@archestra/shared/dreamer";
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
import type {
  DreamerCuratorKeptOutcome,
  DreamerPieceSnapshot,
} from "@/types/dreamer";
import dreamerRunsTable from "./dreamer-run";
import organizationsTable from "./organization";

/**
 * Dreamer: what one curator scope of a run did, kept for debugging after the
 * run's own state is gone. It quotes people's sessions, so it lives at most
 * `DREAMER_TRAJECTORY_RETENTION_DAYS` and goes with any withdrawal of a piece
 * in `sources`.
 */
export const dreamerCuratorTrajectoriesTable = pgTable(
  "dreamer_curator_trajectories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .notNull()
      .references(() => dreamerRunsTable.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    scopeKey: text("scope_key").notNull(),
    /**
     * Every piece the scope's turns may quote (the run's evidence and the
     * records its rejected feedback rests on), as snapshots keep them: a
     * withdrawal finds them after their records are gone.
     */
    sources: jsonb("sources").$type<DreamerPieceSnapshot[]>().notNull(),
    /**
     * How the scope's agent ended, a failure with where and why; null while
     * it runs, or if it never ended.
     */
    outcome: jsonb("outcome").$type<DreamerCuratorKeptOutcome>(),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("dreamer_curator_trajectories_run_scope_uidx").on(
      table.runId,
      table.scopeKey,
    ),
    index("dreamer_curator_trajectories_org_idx").on(table.organizationId),
    index("dreamer_curator_trajectories_created_at_idx").on(table.createdAt),
  ],
);

/**
 * One model turn of a trajectory, in the order the relay answered them; a
 * scope resumed after a crash appends only the turns its store did not have.
 */
export const dreamerCuratorTurnsTable = pgTable(
  "dreamer_curator_turns",
  {
    id: uuid("id").primaryKey(),
    trajectoryId: uuid("trajectory_id")
      .notNull()
      .references(() => dreamerCuratorTrajectoriesTable.id, {
        onDelete: "cascade",
      }),
    ordinal: integer("ordinal").notNull(),
    purpose: text("purpose").$type<DreamerCuratorTurnPurpose>().notNull(),
    /** What the turn added after the last answer; null for input no store takes. */
    input: jsonb("input").$type<DreamerCuratorTurnInput>(),
    output: jsonb("output").$type<DreamerCuratorTurnOutput>().notNull(),
    /** The host's answers to the turn's host-tool calls, as it gave them. */
    hostResults: jsonb("host_results")
      .$type<DreamerCuratorHostResult[]>()
      .notNull()
      .default([]),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    index("dreamer_curator_turns_trajectory_idx").on(
      table.trajectoryId,
      table.ordinal,
    ),
  ],
);
