import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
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
  A2ATaskFailure,
  A2ATaskState,
  A2ATaskTraceContext,
} from "@/types/a2a-task";
import a2aContextTable from "./a2a-context";
import agentsTable from "./agent";

const a2aTaskTable = pgTable(
  "a2a_task",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    contextId: uuid("context_id")
      .notNull()
      .references(() => a2aContextTable.id, { onDelete: "cascade" }),
    /**
     * Agent the task was created against. Nullable for pre-existing rows and
     * for tasks whose agent was deleted (SET NULL keeps the task and its
     * context history intact); when set, task reads/cancels/subscribes must
     * match the route's agent, and NULL rows fall back to actor/context
     * ownership validation alone.
     */
    agentId: uuid("agent_id").references(() => agentsTable.id, {
      onDelete: "set null",
    }),
    state: text("state").$type<A2ATaskState>().notNull(),
    /** Human-readable reason for a FAILED or CANCELED terminal state. */
    statusReason: text("status_reason"),
    /**
     * Stable code and retry hint for a FAILED Agent Runtime task. Null for
     * every other state, for non-runtime tasks, and for rows settled before
     * classification existed.
     */
    failure: jsonb("failure").$type<A2ATaskFailure>(),
    /**
     * W3C trace context of the request that started the task, stored only for
     * a caller whose spans continue its own trace. A later request that feeds
     * the task without a trace context of its own, on any replica, continues
     * this one. Null groups the task's spans by session.
     */
    traceContext: jsonb("trace_context").$type<A2ATaskTraceContext>(),
    /**
     * When `state` last changed. This — not `updatedAt` — is the protocol's
     * `TaskStatus.timestamp` and the ListTasks ordering/cursor key, so
     * heartbeats and message appends can never reorder pagination.
     */
    stateChangedAt: timestamp("state_changed_at", { mode: "date" }),
    /**
     * Liveness signal of the run currently executing this task. Touched every
     * ~30s while a run is active; a task in an active state whose heartbeat
     * went stale is an orphan (its pod died) and gets reaped to FAILED.
     */
    lastHeartbeatAt: timestamp("last_heartbeat_at", { mode: "date" }),
    /**
     * Allocator for `a2a_task_event.seq`: incremented and read in the same
     * transaction that inserts the event, so sequences are gapless and
     * strictly ordered per task (mirrors `skill_sandboxes.next_replay_sequence`).
     */
    nextEventSeq: integer("next_event_seq").notNull().default(1),
    /**
     * The task whose agent delegated this one to another agent's run. Set
     * once, when the run starts, and only after the starter was shown to own
     * that task. Later turns of the same run carry it too, so a task's
     * descendants are every turn of every run it started. SET NULL: a child
     * outlives a pruned parent.
     */
    parentTaskId: uuid("parent_task_id").references(
      (): AnyPgColumn => a2aTaskTable.id,
      { onDelete: "set null" },
    ),
    /**
     * The delegated task whose result this task delivers back to the
     * conversation that started it. Unique, so one finished run starts at
     * most one follow-up however often its delivery is retried.
     */
    followUpOfTaskId: uuid("follow_up_of_task_id").references(
      (): AnyPgColumn => a2aTaskTable.id,
      { onDelete: "set null" },
    ),
    /**
     * Name of the agent's runtime the caller picked for this task. Null runs
     * the agent's default.
     */
    runtimeOption: text("runtime_option"),
    /**
     * Whether a background run this task's agent delegates reports back as a
     * follow-up task in this task's context. True for a task a client
     * submitted over the A2A protocol, and for the follow-ups of such a task:
     * there a caller is reading the context. False everywhere else, where the
     * result has its own way back (a chat thread, an email) or none.
     */
    deliversDelegatedResults: boolean("delivers_delegated_results")
      .notNull()
      .default(false),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index("a2a_task_context_id_idx").on(table.contextId),
    index("a2a_task_updated_at_idx").on(table.updatedAt),
    index("a2a_task_parent_task_id_idx")
      .on(table.parentTaskId)
      .where(sql`${table.parentTaskId} IS NOT NULL`),
    uniqueIndex("a2a_task_follow_up_of_task_id_uidx")
      .on(table.followUpOfTaskId)
      .where(sql`${table.followUpOfTaskId} IS NOT NULL`),
    // ListTasks scans an actor's contexts' tasks ordered by status change;
    // the cursor is (stateChangedAt, id).
    index("a2a_task_agent_state_changed_idx").on(
      table.agentId,
      table.stateChangedAt,
      table.id,
    ),
    // Reaper scans: only tasks claiming a live run are candidates, so a
    // partial index keeps the periodic stale-heartbeat scan off the table.
    index("a2a_task_active_heartbeat_idx")
      .on(table.lastHeartbeatAt)
      .where(
        sql`${table.state} IN ('TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING')`,
      ),
  ],
);

export default a2aTaskTable;
