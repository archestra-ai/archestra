import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import dreamerRunsTable from "./dreamer-run";
import llmProviderApiKeysTable from "./llm-provider-api-key";
import organizationsTable from "./organization";

/**
 * Dreamer: a Miner batch sent to OpenRouter and not deleted there yet. Its
 * requests quote sessions, so the row outlives the run's state (which a
 * failed, stale or scrubbed run drops) until OpenRouter confirms the delete.
 */
const dreamerMinerBatchesTable = pgTable(
  "dreamer_miner_batches",
  {
    /** OpenRouter's id of the batch. */
    batchId: text("batch_id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    /** Nulled rather than cascaded: the batch must still be deleted. */
    runId: uuid("run_id").references(() => dreamerRunsTable.id, {
      onDelete: "set null",
    }),
    /**
     * The key that sent it: only its account can delete it. Deleting the key
     * gives the batch up, as nothing else could delete it.
     */
    llmApiKeyId: uuid("llm_api_key_id")
      .notNull()
      .references(() => llmProviderApiKeysTable.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [index("dreamer_miner_batches_org_idx").on(table.organizationId)],
);

export default dreamerMinerBatchesTable;
