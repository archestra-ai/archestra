import { boolean, pgTable, text, uuid, varchar } from "drizzle-orm/pg-core";
import type {
  GuardrailsMode,
  HumanApprovalMode,
  PersonApproval,
  UnapprovableBlockMode,
  UnsupportedAppaClientAction,
} from "@/types/guardrails-policy";
import llmProviderApiKeysTable from "./llm-provider-api-key";
import modelsTable from "./model";
import modelPoolsTable from "./model-pool";

// One row for the deployment; deliberately not owned by an organization.
const guardrailsDeploymentTable = pgTable("guardrails_deployment", {
  id: text("id").primaryKey(),
  // Null until an administrator saves them; read derives them from the
  // legacy columns below.
  mode: varchar("mode", { length: 16 }).$type<GuardrailsMode>(),
  personApproval: varchar("person_approval", {
    length: 16,
  }).$type<PersonApproval>(),
  enforcedMarks: text("enforced_marks").array(),
  /**
   * @deprecated Legacy switch, superseded by `mode`. A save of the settings
   * above also writes its closest legacy tuple, for older replicas and a
   * rollback.
   */
  enabled: boolean("enabled").notNull().default(false),
  unsupportedClientAction: varchar("unsupported_client_action", { length: 16 })
    .$type<UnsupportedAppaClientAction>()
    .notNull()
    .default("bypass"),
  /** Unused; a later migration drops it. */
  unusedYellSwitch: boolean("superyell_enabled").notNull().default(true),
  /**
   * @deprecated Superseded by `personApproval`; derived from it and written
   * for older replicas and a rollback.
   */
  humanApprovalMode: varchar("human_approval_mode", { length: 16 })
    .$type<HumanApprovalMode>()
    .notNull()
    .default("block"),
  /**
   * @deprecated Superseded by `mode`; derived from it and written for older
   * replicas and a rollback.
   */
  unapprovableBlockMode: varchar("unapprovable_block_mode", { length: 16 })
    .$type<UnapprovableBlockMode>()
    .notNull()
    .default("refuse"),
  // The model and key `builtin = "archestra"` annotators answer with, set
  // together. Both null: the organization's default model.
  annotatorModelId: uuid("annotator_model_id").references(
    () => modelsTable.id,
    {
      onDelete: "set null",
    },
  ),
  annotatorLlmApiKeyId: uuid("annotator_llm_api_key_id").references(
    () => llmProviderApiKeysTable.id,
    { onDelete: "set null" },
  ),
  // A model pool the annotators answer with instead: the model and key then
  // hold one of its members, and calls fail over across the pool.
  annotatorModelPoolId: uuid("annotator_model_pool_id").references(
    () => modelPoolsTable.id,
    { onDelete: "set null" },
  ),
  // The model and key that write review summaries on approval cards, set
  // together. Both null: no summaries. Never the organization's default model,
  // because a summary sends the call's arguments to the model.
  reviewSummaryModelId: uuid("review_summary_model_id").references(
    () => modelsTable.id,
    { onDelete: "set null" },
  ),
  reviewSummaryLlmApiKeyId: uuid("review_summary_llm_api_key_id").references(
    () => llmProviderApiKeysTable.id,
    { onDelete: "set null" },
  ),
  // A model pool review summaries are written with, as for the annotators.
  reviewSummaryModelPoolId: uuid("review_summary_model_pool_id").references(
    () => modelPoolsTable.id,
    { onDelete: "set null" },
  ),
});
export default guardrailsDeploymentTable;
