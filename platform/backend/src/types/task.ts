import {
  createInsertSchema,
  createSelectSchema,
  createUpdateSchema,
} from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";

export type TaskHandlerContext = {
  taskId: string;
  /**
   * The worker's claim of the task, for a handler that fences its own
   * writes with it; absent when a handler runs outside the queue.
   */
  claim?: TaskClaim;
  /**
   * Aborts when the worker gives up waiting for in-flight tasks during
   * shutdown. A handler that can stop cleanly should do so and throw
   * TaskInterruptedByShutdownError so the task is re-queued.
   */
  shutdownSignal?: AbortSignal;
};
export type TaskHandler = (
  payload: Record<string, unknown>,
  context: TaskHandlerContext,
) => Promise<void>;

export const TaskStatusSchema = z.enum([
  "pending",
  "processing",
  "completed",
  "dead",
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskTypeSchema = z.enum([
  "connector_sync",
  "batch_embedding",
  "permission_sync",
  "check_due_connectors",
  "check_due_permission_syncs",
  "check_due_schedule_triggers",
  "schedule_trigger_run_execute",
  "audit_log_cleanup",
  "nocturne_trajectory_cleanup",
  "audit_log_export",
  "headless_sandbox_cleanup",
  "task_history_cleanup",
  "content_retention_cleanup",
  "content_encryption_backfill",
  "check_due_openappa_github_syncs",
  "openappa_github_sync",
  "openappa_policy_validation",
  "check_due_skill_github_syncs",
  "skill_github_sync",
  "check_due_plugin_github_syncs",
  "plugin_github_sync",
  "skill_publication_backfill",
  "interaction_session_preview_backfill",
  "llm_usage_rollup",
  "cost_export",
  "cost_export_run",
  "log_archive",
  "mcp_tool_description_backfill",
  "tool_search_text_reconcile",
  "interaction_user_activity_rebuild",
  "p4_shim_reconcile",
  "kb_bm25_stats_refresh",
  "openappa_effective_policy_recompile",
  "openappa_unenforced_cleanup",
  "llm_model_sync",
  "agent_run_attention_notice",
  "auto_routing_dispatch",
  "auto_routing_fit",
  "auto_routing_backfill",
  "check_due_model_cost_backfills",
  "model_cost_backfill",
  "jira_chatops_event",
  "jira_chatops_poll",
  "chatops_message_replay",
  "nocturne_run_v2",
  "webhook_trigger_delivery_execute",
  "webhook_trigger_delivery_cleanup",
  "user_deletion",
  "user_deletion_sweep",
  "check_due_llm_batch_settlements",
  "llm_batch_settlement",
]);
export type TaskType = z.infer<typeof TaskTypeSchema>;

export type ConnectorSyncPayload = {
  connectorId: string;
  continuationCount?: number;
};
export type BatchEmbeddingPayload = {
  documentIds: string[];
  connectorRunId: string;
};
export type PermissionSyncPayload = {
  connectorId: string;
};
export type SkillGithubSyncPayload = {
  skillId: string;
};
export type PluginGithubSyncPayload = {
  pluginId: string;
  force?: boolean;
};

// ===== Queue lanes (runtime isolation) =====

/**
 * Execution lanes derived statically from task type (no `tasks` schema change).
 * Each lane has its own dequeue filter and concurrency cap in the worker, so a
 * saturated lane can neither consume another lane's slots nor head-of-line-block
 * its dequeue. `permission_sync` runs wholly in its own lane, isolated from
 * content ingestion and from live queries.
 */
export const TASK_LANES = {
  content: ["connector_sync", "batch_embedding"],
  permission: ["permission_sync"],
  system: [
    "check_due_connectors",
    "check_due_permission_syncs",
    "check_due_schedule_triggers",
    "schedule_trigger_run_execute",
    "audit_log_cleanup",
    "nocturne_trajectory_cleanup",
    "audit_log_export",
    "headless_sandbox_cleanup",
    "task_history_cleanup",
    "content_retention_cleanup",
    "content_encryption_backfill",
    "check_due_openappa_github_syncs",
    "openappa_github_sync",
    "openappa_policy_validation",
    "check_due_skill_github_syncs",
    "skill_github_sync",
    "check_due_plugin_github_syncs",
    "plugin_github_sync",
    "skill_publication_backfill",
    "interaction_session_preview_backfill",
    "llm_usage_rollup",
    "cost_export",
    "cost_export_run",
    "log_archive",
    "mcp_tool_description_backfill",
    "tool_search_text_reconcile",
    "interaction_user_activity_rebuild",
    "p4_shim_reconcile",
    "kb_bm25_stats_refresh",
    "openappa_effective_policy_recompile",
    "openappa_unenforced_cleanup",
    "llm_model_sync",
    "agent_run_attention_notice",
    "auto_routing_dispatch",
    "auto_routing_fit",
    "auto_routing_backfill",
    "check_due_model_cost_backfills",
    "model_cost_backfill",
    "jira_chatops_event",
    "jira_chatops_poll",
    "chatops_message_replay",
    "nocturne_run_v2",
    "webhook_trigger_delivery_execute",
    "webhook_trigger_delivery_cleanup",
    "user_deletion",
    "user_deletion_sweep",
    "check_due_llm_batch_settlements",
    "llm_batch_settlement",
  ],
} as const satisfies Record<string, TaskType[]>;

export type TaskLane = keyof typeof TASK_LANES;

export const SelectTaskSchema = createSelectSchema(schema.tasksTable, {
  taskType: TaskTypeSchema,
  status: TaskStatusSchema,
});
export const InsertTaskSchema = createInsertSchema(schema.tasksTable, {
  taskType: TaskTypeSchema,
  status: TaskStatusSchema.optional(),
}).omit({ id: true, createdAt: true });
export const UpdateTaskSchema = createUpdateSchema(schema.tasksTable, {
  status: TaskStatusSchema.optional(),
}).pick({
  status: true,
  startedAt: true,
  completedAt: true,
  lastError: true,
  scheduledFor: true,
});

export type Task = z.infer<typeof SelectTaskSchema>;
export type InsertTask = z.infer<typeof InsertTaskSchema>;

/**
 * A worker's lease on a task row. The generation is the claim's `started_at`
 * as the DB's own text (microseconds, no client time zone), so it round-trips
 * exactly; a reclaim stamps a new one, which fences out the previous worker.
 */
export type TaskClaim = {
  readonly id: string;
  readonly generation: string & { readonly __brand: "TaskClaimGeneration" };
};
export type ClaimedTask = Task & { readonly claim: TaskClaim };
export type UpdateTask = z.infer<typeof UpdateTaskSchema>;
