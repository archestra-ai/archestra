import type { NocturneThresholds } from "@archestra/shared/nocturne";
import {
  boolean,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import llmProviderApiKeysTable from "./llm-provider-api-key";
import modelsTable from "./model";
import organizationsTable from "./organization";
import runtimeCredentialDefinitionsTable from "./runtime-credential-definition";

/**
 * Nocturne: the organization's settings of the pipeline. The LLM key and the
 * model of the Miner and of the run (a null key: the organization's default
 * key and model), and the thresholds of the steps (a threshold left out
 * keeps the pipeline's own number).
 */
const nocturneSettingsTable = pgTable("dreamer_settings", {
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
  /** The Grouper's own key; null for the run's key. */
  grouperLlmApiKeyId: uuid("grouper_llm_api_key_id").references(
    () => llmProviderApiKeysTable.id,
    { onDelete: "set null" },
  ),
  /** A model of the Grouper's key, else of the run's; null for the run's model. */
  grouperModelId: uuid("grouper_model_id").references(() => modelsTable.id, {
    onDelete: "set null",
  }),
  /**
   * The organization's GitHub App or GitHub token: the Curator reads the
   * allowlisted repos with it, and Nocturne opens pull requests in them with
   * it. Null reads public repos only, and opens no pull request.
   */
  githubAppConfigId: uuid("github_app_config_id").references(
    () => runtimeCredentialDefinitionsTable.id,
    { onDelete: "set null" },
  ),
  /** The only repos the credential reads and opens pull requests in, canonical; null for none (public repos are read anonymously). */
  repoAllowlist: text("repo_allowlist").array(),
  /** Mine through OpenRouter's Batch API when the Miner's model allows it. */
  minerBatch: boolean("miner_batch").notNull().default(false),
  /**
   * The key of Nocturne's System-1 decisions (pre-Miner triage, proposal
   * scoring); null for none: no decision call is made, and ranking stays by
   * weight. Never borrowed from chat or the auto-router.
   */
  decisionLlmApiKeyId: uuid("decision_llm_api_key_id").references(
    () => llmProviderApiKeysTable.id,
    { onDelete: "set null" },
  ),
  /** A model of the decision key; null for the provider's default. */
  decisionModelId: uuid("decision_model_id").references(() => modelsTable.id, {
    onDelete: "set null",
  }),
  /**
   * Organization-wide steering for the Curator: what to focus on and what to
   * keep. Read by every scope's Curator as data, from the next run on.
   */
  instructions: text("instructions"),
  thresholds: jsonb("thresholds")
    .$type<Partial<NocturneThresholds>>()
    .notNull()
    .default({}),
  updatedAt: timestamp("updated_at", { mode: "date" })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export default nocturneSettingsTable;
