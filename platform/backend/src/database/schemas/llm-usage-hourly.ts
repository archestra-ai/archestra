import type {
  BillingMode,
  InteractionSource,
  SupportedProviderDiscriminator,
} from "@archestra/shared";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type {
  MCPGatewayAuthMethod,
  McpGatewayCallSource,
  ToolOwnerType,
} from "@/types";
import type { AttributionLabels } from "@/types/attribution-label";
import type { InteractionAuthMethod } from "@/types/interaction";

/**
 * Hourly totals of `interactions` (split by the models their billing receipts
 * charged), so cost statistics over long ranges read a few rows per hour
 * instead of every request.
 *
 * A cache, not a source of truth: every row is recomputed from `interactions`
 * and `interaction_billing`, and readers combine it with raw rows for the parts
 * of a window it does not cover (see `LlmUsageRollupModel`). Key columns are
 * copied verbatim from the source rows, never resolved, so a reader applies
 * the same joins and filters (organization scope, team grants, agent types) as
 * it does on raw rows.
 *
 * Two families of measures reproduce the two ways statistics count today:
 * - the request family (`requests` … `max_created_at`) holds each request's own
 *   columns once, on the row of the model that served the request (its
 *   receipt's parent model, or the request's model without a receipt), so a
 *   SUM over any grouping equals the SUM over the raw requests;
 * - the `model_*` family holds the per-model split of each receipt, falling
 *   back to the request's columns without one.
 *
 * No unique key: an hour is replaced as a whole and readers always aggregate.
 * No foreign keys: an id here is only as current as the raw rows it was
 * computed from, and a change to those rows (including the ON DELETE SET NULL
 * of a deleted user, agent or key) recomputes the hour.
 */
export const llmUsageHourlyTable = pgTable(
  "llm_usage_hourly",
  usageColumns(),
  (table) => [
    index("llm_usage_hourly_hour_idx").on(table.hour),
    // Hours rolled before `run` existed, which the rollup refreshes newest
    // first and Adoption reads from raw rows until then.
    index("llm_usage_hourly_run_unknown_idx")
      .on(table.hour)
      .where(sql`${table.run} IS NULL`),
  ],
);

/**
 * `llm_usage_hourly` summed by UTC day, so long windows read a few rows per
 * day. `hour` holds the start of the day. A day's rows exist once all of its
 * hours are rolled, and are computed again with any of its hours, in the same
 * transaction. Readers skip a day with a marked hour and read its hours
 * instead.
 */
export const llmUsageDailyTable = pgTable(
  "llm_usage_daily",
  usageColumns(),
  (table) => [index("llm_usage_daily_hour_idx").on(table.hour)],
);

/**
 * Where each session starts within an hour: per hour, session and agent, the
 * first request of the hour (by `created_at`, then `id`) and the columns that
 * place it in a group. Agent usage counts a session once, in the group of its
 * first request in the range, so these rows are not summed: a reader takes
 * the earliest row of each session across the hours of its window.
 *
 * Computed by the same rollup as `llm_usage_hourly`, with marks of its own
 * (`agent_usage_rollup_dirty`); the same rules apply (a cache, no keys, ids
 * copied verbatim).
 */
export const llmSessionHourlyTable = pgTable(
  "llm_session_hourly",
  {
    hour: timestamp("hour", { mode: "date" }).notNull(),
    sessionId: varchar("session_id").notNull(),
    profileId: uuid("profile_id"),
    /** The first request of the session and agent in the hour. */
    interactionId: uuid("interaction_id").notNull(),
    startedAt: timestamp("started_at", { mode: "date" }).notNull(),
    source: varchar("source").$type<InteractionSource>(),
    externalAgentId: varchar("external_agent_id"),
    userId: text("user_id"),
    passthroughVirtualKeyId: uuid("passthrough_virtual_key_id"),
  },
  (table) => [index("llm_session_hourly_hour_idx").on(table.hour)],
);

/**
 * Hourly counts of MCP `tools/call` requests from `mcp_tool_calls`, by the
 * columns agent usage groups and scopes them by. Computed with
 * `llm_session_hourly`, from the same marks (triggers on `mcp_tool_calls`
 * mark hours too); the same rules as `llm_usage_hourly` apply.
 */
export const mcpToolCallHourlyTable = pgTable(
  "mcp_tool_call_hourly",
  {
    hour: timestamp("hour", { mode: "date" }).notNull(),
    agentId: uuid("agent_id"),
    appId: uuid("app_id"),
    ownerType: varchar("owner_type").$type<ToolOwnerType>().notNull(),
    userId: text("user_id"),
    oauthClientId: text("oauth_client_id"),
    source: varchar("source").$type<McpGatewayCallSource>(),
    authMethod: varchar("auth_method").$type<MCPGatewayAuthMethod>(),
    /** Whether the calls belong to an agent run (`run_id` is set). */
    run: boolean("run").notNull(),
    calls: integer("calls").notNull(),
  },
  (table) => [index("mcp_tool_call_hourly_hour_idx").on(table.hour)],
);

/**
 * How far `llm_usage_hourly` reaches: every hour before `rolled_through` has
 * been computed at least once. One row, written by the first roll; no row
 * means nothing is rolled yet.
 *
 * `[agent_usage_from, agent_usage_through)`: the rolled hours that also have
 * their `llm_session_hourly` and `mcp_tool_call_hourly` rows. Hours rolled
 * before those tables existed are filled in newest first, moving
 * `agent_usage_from` back. Only a version that writes those rows moves
 * `agent_usage_through`, so hours an older version rolls meanwhile (during a
 * rollout or after a rollback) are left out until they are filled in.
 */
export const llmUsageRollupStateTable = pgTable("llm_usage_rollup_state", {
  id: integer("id").primaryKey(),
  rolledThrough: timestamp("rolled_through", { mode: "date" }),
  agentUsageFrom: timestamp("agent_usage_from", { mode: "date" }),
  agentUsageThrough: timestamp("agent_usage_through", { mode: "date" }),
});

/**
 * Rolled hours to compute again.
 *
 * Database triggers on `interactions` and `interaction_billing` mark an hour
 * when a row in it changes after the hour was rolled, bumping `version`; the
 * rollup clears a mark only if `version` is still what it read before the
 * recompute, so a change racing a recompute keeps its mark. Readers take
 * marked hours from raw rows until then.
 *
 * `settle_after` (a transaction id) is set once an hour has been computed: the
 * hour is computed one final time when every transaction that was running at
 * that point has ended, so a row committed late by one of them is included.
 * Readers take every marked hour, settling or not, from raw rows.
 */
export const llmUsageRollupDirtyTable = pgTable("llm_usage_rollup_dirty", {
  hour: timestamp("hour", { mode: "date" }).primaryKey(),
  version: bigint("version", { mode: "number" }).notNull().default(1),
  settleAfter: bigint("settle_after", { mode: "number" }),
});

/**
 * Hours whose agent usage rows (`llm_session_hourly`, `mcp_tool_call_hourly`)
 * to compute again; like `llm_usage_rollup_dirty`, and marked by the same
 * triggers. Kept apart so an older version, which recomputes only
 * `llm_usage_hourly`, never clears a mark these rows still need.
 */
export const agentUsageRollupDirtyTable = pgTable("agent_usage_rollup_dirty", {
  hour: timestamp("hour", { mode: "date" }).primaryKey(),
  version: bigint("version", { mode: "number" }).notNull().default(1),
  settleAfter: bigint("settle_after", { mode: "number" }),
});

// =============================================================================
// Internal helpers
// =============================================================================

/** The columns of both rollup tables (fresh builders for each table). */
function usageColumns() {
  return {
    hour: timestamp("hour", { mode: "date" }).notNull(),
    profileId: uuid("profile_id"),
    connectorId: uuid("connector_id"),
    appId: uuid("app_id"),
    billingTeamId: text("billing_team_id"),
    userId: text("user_id"),
    serviceAccountId: uuid("service_account_id"),
    authMethod: varchar("auth_method").$type<InteractionAuthMethod>(),
    virtualKeyId: uuid("virtual_key_id"),
    passthroughVirtualKeyId: uuid("passthrough_virtual_key_id"),
    authenticatedAppId: text("authenticated_app_id"),
    authenticatedAppName: varchar("authenticated_app_name"),
    providerApiKeyId: uuid("provider_api_key_id"),
    modelPoolId: uuid("model_pool_id"),
    externalAgentId: varchar("external_agent_id"),
    type: varchar("type").$type<SupportedProviderDiscriminator>().notNull(),
    model: varchar("model"),
    billedModel: varchar("billed_model"),
    billingMode: varchar("billing_mode").$type<BillingMode>().notNull(),
    /** `COALESCE(receipt.attribution_labels, interaction.attribution_labels)`. */
    attributionLabels: jsonb("attribution_labels").$type<AttributionLabels>(),

    requests: integer("requests").notNull(),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull(),
    /** Input tokens of requests whose input count was not estimated. */
    reportedInputTokens: bigint("reported_input_tokens", {
      mode: "number",
    }).notNull(),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull(),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }).notNull(),
    cacheWriteTokens: bigint("cache_write_tokens", {
      mode: "number",
    }).notNull(),
    cost: numeric("cost").notNull(),
    baselineCost: numeric("baseline_cost").notNull(),
    cacheSavings: numeric("cache_savings").notNull(),
    failedOverAttempts: integer("failed_over_attempts").notNull(),
    /** Newest request of the group; null on a row holding only a model split. */
    maxCreatedAt: timestamp("max_created_at", { mode: "date" }),

    modelInputTokens: bigint("model_input_tokens", {
      mode: "number",
    }).notNull(),
    modelReportedInputTokens: bigint("model_reported_input_tokens", {
      mode: "number",
    }).notNull(),
    modelOutputTokens: bigint("model_output_tokens", {
      mode: "number",
    }).notNull(),
    modelCacheReadTokens: bigint("model_cache_read_tokens", {
      mode: "number",
    }).notNull(),
    modelCacheWriteTokens: bigint("model_cache_write_tokens", {
      mode: "number",
    }).notNull(),
    modelCost: numeric("model_cost").notNull(),
    modelBaselineCost: numeric("model_baseline_cost").notNull(),
    modelCacheSavings: numeric("model_cache_savings").notNull(),
    // What sent the requests (Slack, Chat, a coding client's turn kind);
    // the Logs page counts and filters by it. Null on hours rolled before it.
    source: varchar("source").$type<InteractionSource>(),
    // Requests whose response was an error (`interactions.failed`).
    failedRequests: integer("failed_requests").notNull().default(0),
    // Whether the requests belong to an agent run (`interactions.run_id` is
    // set). Null on hours rolled before it, until the rollup refreshes them.
    run: boolean("run"),
    // Reasoning effort the requests asked for (`interactions.reasoning_effort`).
    // Null for requests that did not record it.
    reasoningEffort: varchar("reasoning_effort"),
  };
}
