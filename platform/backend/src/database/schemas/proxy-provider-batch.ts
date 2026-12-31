import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  ProxyBatchAttribution,
  ProxyBatchState,
} from "@/types/proxy-provider-batch";

/**
 * One row per provider batch created through the LLM proxy. It records who
 * owns the batch, what was admitted against quotas, and whether its usage has
 * been settled. Batch payloads never enter this table.
 */
const proxyProviderBatchesTable = pgTable(
  "proxy_provider_batches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull(),
    principalKind: text("principal_kind").notNull(),
    principalId: text("principal_id").notNull(),
    provider: text("provider").notNull(),
    /** The provider's API surface: one provider can expose more than one batch API. */
    api: text("api").notNull(),
    accountBinding: text("account_binding").notNull(),
    providerApiKeyId: text("provider_api_key_id").notNull(),
    agentId: text("agent_id").notNull(),
    /** Null until the provider confirms creation. */
    upstreamBatchId: text("upstream_batch_id"),
    state: text("state").$type<ProxyBatchState>().notNull(),
    failureReason: text("failure_reason"),
    settlementAttempts: integer("settlement_attempts").notNull().default(0),
    nextPollAt: timestamp("next_poll_at", { mode: "date", withTimezone: true }),
    requestCount: integer("request_count").notNull(),
    /** Requests admitted per model, charged to request quotas at creation. */
    requestsByModel: jsonb("requests_by_model")
      .$type<Record<string, number>>()
      .notNull(),
    attribution: jsonb("attribution").$type<ProxyBatchAttribution>().notNull(),
    /** Provider-specific facts settlement needs, such as an output location. */
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
    settledAt: timestamp("settled_at", { mode: "date", withTimezone: true }),
  },
  (table) => [
    index("proxy_provider_batches_scope_idx").on(
      table.organizationId,
      table.principalKind,
      table.principalId,
      table.provider,
      table.accountBinding,
    ),
    index("proxy_provider_batches_due_idx").on(table.state, table.nextPollAt),
    index("proxy_provider_batches_upstream_idx").on(
      table.provider,
      table.upstreamBatchId,
    ),
  ],
);

export default proxyProviderBatchesTable;
