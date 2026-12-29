import {
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import llmProviderApiKeysTable from "./llm-provider-api-key";
import nocturneRunsTable from "./nocturne-run";
import organizationsTable from "./organization";

/**
 * Nocturne: a Miner batch that may be at OpenRouter and is not deleted there
 * yet. Its requests quote sessions, so the row outlives the run's state
 * (which a failed, stale or scrubbed run drops) until OpenRouter confirms
 * the delete. It is written before the batch is sent, so a send whose
 * answer never came still leaves a trace to look for.
 */
const nocturneMinerBatchesTable = pgTable(
  "dreamer_miner_batches",
  {
    /** The run state's slot of the batch. */
    id: uuid("id").primaryKey(),
    /**
     * OpenRouter's id of the batch, once it is shown to be ours: by the
     * answer to its send, or by results that carry its `custom_ids`. Null:
     * maybe sent, not found yet. Only a batch with an id here is ever
     * cancelled or deleted.
     */
    batchId: text("batch_id").unique(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    /** Nulled rather than cascaded: the batch must still be deleted. */
    runId: uuid("run_id").references(() => nocturneRunsTable.id, {
      onDelete: "set null",
    }),
    /**
     * The key that sent it: only its account can delete it. Deleting the key
     * gives the batch up, as nothing else could delete it.
     */
    llmApiKeyId: uuid("llm_api_key_id")
      .notNull()
      .references(() => llmProviderApiKeysTable.id, { onDelete: "cascade" }),
    /**
     * The account the key reached when the batch was sent (a hash of its
     * base URL and secret): a key whose secret was replaced since reaches
     * another account, whose answers say nothing about this batch.
     */
    account: text("account").notNull(),
    /** The names OpenRouter may list the batch's model under. */
    models: jsonb("models").$type<string[]>().notNull(),
    /** Its requests' ids: results carrying them show the batch is ours. */
    customIds: jsonb("custom_ids").$type<string[]>().notNull(),
    /** When it was (about to be) sent. */
    sentAt: timestamp("sent_at", { mode: "date" }).notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [index("dreamer_miner_batches_org_idx").on(table.organizationId)],
);

export default nocturneMinerBatchesTable;
