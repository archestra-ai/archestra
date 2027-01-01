import type {
  ReasoningEffortLevel,
  SupportedEmbeddingDimension,
  SupportedProvider,
  SupportedProviderEndpoint,
} from "@archestra/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

import type {
  ConfiguredParameters,
  ModelDefaultParameters,
  ModelInputModality,
  ModelOutputModality,
  SyncedLongContextPricing,
} from "@/types";

/**
 * Models table - stores capability and pricing metadata fetched from models.dev API.
 *
 * This table caches model information like input/output modalities, tool calling support,
 * context window size, and pricing. Data is synced periodically from models.dev.
 */
const modelsTable = pgTable(
  "models",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    /** External source model ID format, e.g., "anthropic/claude-3-opus" */
    externalId: text("external_id").notNull(),

    /** Archestra provider name (mapped from external source) */
    provider: text("provider").$type<SupportedProvider>().notNull(),

    /** Model ID in Archestra format (without provider prefix) */
    modelId: text("model_id").notNull(),

    /** Human-readable model description */
    description: text("description"),

    /** Maximum context window size in tokens */
    contextLength: integer("context_length"),

    /** Maximum output size in tokens (from the model source's output limit) */
    outputLength: integer("output_length"),

    /**
     * Admin-set context window, in tokens. Overrides `contextLength` when set.
     *
     * Separate from `contextLength` rather than an edit to it, mirroring the
     * `custom_price_per_million_*` columns: a provider catalog that publishes
     * no limits at all (self-hosted endpoints, proxy-discovered rows) leaves
     * `contextLength` null with nothing for the context ring or the output
     * budget to work from, and an admin has to be able to say what the window
     * is. Keeping the synced value intact is what makes the override clearable
     * back to whatever the provider reports.
     */
    customContextLength: integer("custom_context_length"),

    /**
     * Admin-set maximum output size in tokens. Overrides `outputLength` when
     * set. Same rationale as {@link customContextLength} — and it must be a
     * separate column here, because the sync prefers the freshly synced
     * `output_length` over the stored one, so an edit written into that column
     * would be erased the moment the provider started reporting a limit.
     */
    customOutputLength: integer("custom_output_length"),

    /** Supported input modalities */
    inputModalities: jsonb("input_modalities").$type<ModelInputModality[]>(),

    /** Supported output modalities */
    outputModalities: jsonb("output_modalities").$type<ModelOutputModality[]>(),

    /** Whether the model supports function/tool calling */
    supportsToolCalling: boolean("supports_tool_calling"),

    /**
     * Whether this model takes a reasoning depth, for providers whose model
     * names carry no such rule. Tri-state: true/false are reported by a source
     * (Ollama's `/api/show` capabilities, or the registry entry describing the
     * weights), null means nothing said so and the composer offers nothing.
     *
     * Only self-hosted providers read this column: openai/anthropic/gemini ids
     * are vendor-fixed, so their rules stay in code where a wrong row cannot
     * turn the control on for a model that would 400 on it.
     */
    supportsReasoningEffort: boolean("supports_reasoning_effort"),

    /**
     * Provider surfaces this model can be invoked through, when the provider
     * publishes that per model. Null for every provider that serves one wire
     * format, which is all of them except GitHub Copilot: its Codex and
     * GPT-5.x models accept only `/responses` while the rest accept only
     * `/chat/completions`, and both families use bare ids, so the surface has
     * to be carried on the row to survive to request time.
     */
    supportedEndpoints: jsonb("supported_endpoints").$type<
      SupportedProviderEndpoint[]
    >(),

    /**
     * The `reasoning_effort` levels this model accepts, as the provider
     * publishes them per model: GitHub Copilot's `supports.reasoning_effort`,
     * the ChatGPT Codex catalog's `supported_reasoning_levels`, or a LiteLLM
     * `/model/info` deployment's `supports_*_reasoning_effort` flags.
     * Tri-state: an empty array means the provider says the model takes no
     * level, null means no provider said anything and the catalogue falls back
     * to Archestra's own per-model rules (see `ModelModel.toCapabilities`).
     */
    supportedReasoningEfforts: jsonb("supported_reasoning_efforts").$type<
      ReasoningEffortLevel[]
    >(),

    /**
     * The reasoning effort levels an administrator keeps out of pickers: the
     * chat composer does not offer them and the model catalogues leave them
     * out of the visible levels. Null or empty hides none. Like `ignored`,
     * this is about what is presented: the LLM proxy still serves a request
     * that names a hidden level.
     */
    hiddenReasoningEfforts: jsonb("hidden_reasoning_efforts").$type<
      ReasoningEffortLevel[]
    >(),

    /** Price per token for prompt/input (in dollars) */
    promptPricePerToken: numeric("prompt_price_per_token", {
      precision: 20,
      scale: 12,
    }),

    /** Price per token for completion/output (in dollars) */
    completionPricePerToken: numeric("completion_price_per_token", {
      precision: 20,
      scale: 12,
    }),

    /**
     * Price per token for reading a cached input token (in dollars). Synced from
     * the model registry; null when the registry omits cache pricing for this model.
     */
    cacheReadPricePerToken: numeric("cache_read_price_per_token", {
      precision: 20,
      scale: 12,
    }),

    /**
     * Price per token for writing/creating a cached input token at the default
     * (5-minute) TTL, in dollars. Synced from the model registry; null when the
     * registry omits cache pricing. Longer-TTL writes (e.g. Anthropic 1h) are
     * derived from this via a provider multiplier.
     */
    cacheWritePricePerToken: numeric("cache_write_price_per_token", {
      precision: 20,
      scale: 12,
    }),

    /** Custom admin-set price per million tokens for input (nullable, overrides models.dev price) */
    customPricePerMillionInput: numeric("custom_price_per_million_input", {
      precision: 16,
      scale: 8,
    }),

    /** Custom admin-set price per million tokens for output (nullable, overrides models.dev price) */
    customPricePerMillionOutput: numeric("custom_price_per_million_output", {
      precision: 16,
      scale: 8,
    }),

    /** Custom admin-set price per million cache-read tokens (nullable, overrides synced price) */
    customPricePerMillionCacheRead: numeric(
      "custom_price_per_million_cache_read",
      {
        precision: 16,
        scale: 8,
      },
    ),

    /** Custom admin-set price per million cache-write tokens at the default TTL (nullable, overrides synced price) */
    customPricePerMillionCacheWrite: numeric(
      "custom_price_per_million_cache_write",
      {
        precision: 16,
        scale: 8,
      },
    ),

    /** Refreshed from the provider catalog; never overwrites manual tier prices. */
    syncedLongContextPricing: jsonb(
      "synced_long_context_pricing",
    ).$type<SyncedLongContextPricing>(),

    /**
     * Long-context pricing: once a request's prompt (input + cache read +
     * cache write) exceeds this many tokens, the long prices below replace
     * the base prices. Set all five together or none.
     */
    longContextThreshold: integer("long_context_threshold"),
    longContextPricePerMillionInput: numeric(
      "long_context_price_per_million_input",
      { precision: 16, scale: 8 },
    ),
    longContextPricePerMillionOutput: numeric(
      "long_context_price_per_million_output",
      { precision: 16, scale: 8 },
    ),
    longContextPricePerMillionCacheRead: numeric(
      "long_context_price_per_million_cache_read",
      { precision: 16, scale: 8 },
    ),
    longContextPricePerMillionCacheWrite: numeric(
      "long_context_price_per_million_cache_write",
      { precision: 16, scale: 8 },
    ),

    /** Whether this model is unavailable for selection and execution. */
    ignored: boolean("ignored").notNull().default(false),

    /**
     * Embedding dimension metadata. When non-null, the model is treated as an
     * embedding model and can be selected for knowledge base embeddings.
     */
    embeddingDimensions: integer(
      "embedding_dimensions",
    ).$type<SupportedEmbeddingDimension>(),

    /**
     * Provider-reported default generation parameters (Ollama `/api/show`).
     * Not sent at request time — Ollama already applies them itself. `num_ctx`
     * is read by `resolveEffectiveContextLength`, because a Modelfile cap is
     * what actually truncates the prompt and the architectural `context_length`
     * would otherwise overstate the window; the rest is display-only.
     */
    defaultParameters:
      jsonb("default_parameters").$type<ModelDefaultParameters>(),

    /**
     * Admin-configured, per-model generation parameters that ARE applied at
     * request time on every native Ollama (`ollama-native`) chat turn
     * (num_ctx, num_predict, top_k, temperature, think, …). Contrast
     * `default_parameters`, which is display-only. Null/absent → send nothing
     * for that field and inherit Ollama's own default.
     */
    configuredParameters: jsonb(
      "configured_parameters",
    ).$type<ConfiguredParameters>(),

    /** Whether this model was discovered via an LLM Proxy request (ensureModelExists).
     * Models with this flag are preserved even without API key links,
     * so users can define custom token pricing for metrics. */
    discoveredViaLlmProxy: boolean("discovered_via_llm_proxy")
      .notNull()
      .default(false),

    /** When this metadata was last synced from external source */
    lastSyncedAt: timestamp("last_synced_at", { mode: "date" })
      .notNull()
      .defaultNow(),

    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => ({
    /** Unique constraint on provider + model_id to prevent duplicates */
    providerModelUnique: unique("models_provider_model_unique").on(
      table.provider,
      table.modelId,
    ),
    /** Index for fast lookups by provider + model_id */
    providerModelIdx: index("models_provider_model_idx").on(
      table.provider,
      table.modelId,
    ),
    /** Index for lookups by external_id */
    externalIdIdx: index("models_external_id_idx").on(table.externalId),
    longContextPricingCheck: check(
      "models_long_context_pricing_check",
      sql`num_nonnulls(${table.longContextThreshold}, ${table.longContextPricePerMillionInput}, ${table.longContextPricePerMillionOutput}, ${table.longContextPricePerMillionCacheRead}, ${table.longContextPricePerMillionCacheWrite}) IN (0, 5) AND (${table.longContextThreshold} IS NULL OR ${table.longContextThreshold} > 0)`,
    ),
  }),
);

export default modelsTable;
