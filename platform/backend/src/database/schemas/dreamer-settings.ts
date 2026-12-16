import { jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { DreamerThresholds } from "@/types/dreamer";
import llmProviderApiKeysTable from "./llm-provider-api-key";
import modelsTable from "./model";
import organizationsTable from "./organization";

/**
 * Dreamer: the organization's settings of the pipeline. The LLM key and the
 * model of the Miner and of the run (a null key: the organization's default
 * key and model), and the thresholds of the steps (a threshold left out
 * keeps the pipeline's own number).
 */
const dreamerSettingsTable = pgTable("dreamer_settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizationsTable.id, { onDelete: "cascade" }),
  minerLlmApiKeyId: uuid("miner_llm_api_key_id").references(
    () => llmProviderApiKeysTable.id,
    { onDelete: "set null" },
  ),
  minerModelId: uuid("miner_model_id").references(() => modelsTable.id, {
    onDelete: "set null",
  }),
  runLlmApiKeyId: uuid("run_llm_api_key_id").references(
    () => llmProviderApiKeysTable.id,
    { onDelete: "set null" },
  ),
  runModelId: uuid("run_model_id").references(() => modelsTable.id, {
    onDelete: "set null",
  }),
  thresholds: jsonb("thresholds")
    .$type<Partial<DreamerThresholds>>()
    .notNull()
    .default({}),
  updatedAt: timestamp("updated_at", { mode: "date" })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export default dreamerSettingsTable;
