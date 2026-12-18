import {
  type archestraApiTypes,
  compareModelsForDisplay,
  MAX_CONFIGURABLE_NUM_CTX,
  MAX_CUSTOM_MODEL_TOKEN_LIMIT,
  type ReasoningEffortLevel,
  SUPPORTED_EMBEDDING_DIMENSIONS,
} from "@archestra/shared";

export type ModelsPageModelTypeFilter =
  | "all"
  | "chat"
  | "embedding"
  | "decisions";

/**
 * Narrows the page by price: to free models, or to models with no price of
 * their own — all of them, or only those that served requests recently
 * (`used`).
 */
export type ModelsPagePricingFilter = "all" | "free" | "unpriced" | "used";

/** The generated update-route payload shape — never re-declared by hand. */
type ConfiguredParametersBody =
  archestraApiTypes.UpdateModelData["body"]["configuredParameters"];

type UpdateModelEmbeddingDimensions = NonNullable<
  archestraApiTypes.UpdateModelData["body"]["embeddingDimensions"]
>;

/** The model dialog's embedding-size select value: a supported size, or "" for none. */
export type EditModelEmbeddingDimensionsValue =
  | ""
  | `${UpdateModelEmbeddingDimensions}`;

export function getEmbeddingDimensionsString(
  value: UpdateModelEmbeddingDimensions,
): EditModelEmbeddingDimensionsValue {
  return SUPPORTED_EMBEDDING_DIMENSIONS.includes(value) ? `${value}` : "";
}

export function getEmbeddingDimensionsValue(
  value: EditModelEmbeddingDimensionsValue,
): UpdateModelEmbeddingDimensions | null {
  return (
    SUPPORTED_EMBEDDING_DIMENSIONS.find(
      (dimension) => `${dimension}` === value,
    ) ?? null
  );
}

/**
 * String-typed form fields for the native Ollama configured parameters.
 *
 * `seed` is deliberately absent: it is not a knob worth exposing per model, and
 * a fixed seed is rarely what anyone wants across every turn. It still exists in
 * the backend schema, and {@link buildConfiguredParameters} carries any persisted
 * value through untouched rather than dropping it on the next save.
 */
export interface ConfiguredParametersFormValues {
  num_ctx: string;
  num_predict: string;
  top_k: string;
  top_p: string;
  repeat_penalty: string;
  temperature: string;
  stop: string;
  /** The model's default reasoning effort; "" sends none. */
  reasoning_effort: "" | ReasoningEffortLevel;
}

/** The subset of a model row these helpers read. */
type ConfiguredParametersModel = {
  contextLength?: number | null;
  configuredParameters?: ConfiguredParametersBody;
};

export const EMPTY_CONFIGURED_PARAMETERS: ConfiguredParametersFormValues = {
  num_ctx: "",
  num_predict: "",
  top_k: "",
  top_p: "",
  repeat_penalty: "",
  temperature: "",
  stop: "",
  reasoning_effort: "",
};

/**
 * Bounds for each numeric parameter, mirroring the backend
 * `ConfiguredParametersSchema`. Without a client-side rule the backend's 400 is
 * the only feedback, and that 400 is easy to mistake for success.
 */
type NumericParameterRule = {
  min?: number;
  max?: number;
  integer?: boolean;
};

export const OLLAMA_NATIVE_PARAM_RULES: Record<
  keyof Omit<ConfiguredParametersFormValues, "reasoning_effort" | "stop">,
  NumericParameterRule
> = {
  // The max mirrors the server backstop. It is the only ceiling when the row's
  // architectural `contextLength` is null — the common case for a freshly
  // pulled Ollama model — and without it those values reached the backend and
  // returned a bare 400, which is what this table exists to prevent.
  num_ctx: { min: 1, max: MAX_CONFIGURABLE_NUM_CTX, integer: true },
  num_predict: { min: -2, integer: true },
  temperature: { min: 0 },
  top_p: { min: 0, max: 1 },
  top_k: { min: 0, integer: true },
  repeat_penalty: { min: 0 },
};

/**
 * Validate one numeric parameter field, returning `true` or a message in the
 * shape react-hook-form's `rules.validate` expects.
 *
 * `contextLength` additionally caps `num_ctx`: asking for more context than the
 * model architecturally has is rejected by the update route, and catching it
 * here explains the limit instead of surfacing a bare 400.
 */
export function validateConfiguredParameter(params: {
  name: keyof typeof OLLAMA_NATIVE_PARAM_RULES;
  value: string;
  contextLength?: number | null;
}): true | string {
  const { name, value, contextLength } = params;
  const trimmed = value.trim();
  if (!trimmed) return true;

  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return "Must be a number";

  const rule = OLLAMA_NATIVE_PARAM_RULES[name];
  if (rule.integer && !Number.isInteger(parsed)) {
    return "Must be a whole number";
  }
  if (rule.min !== undefined && parsed < rule.min) {
    return `Must be ${rule.min} or greater`;
  }
  if (rule.max !== undefined && parsed > rule.max) {
    return `Must be ${rule.max} or less`;
  }
  if (
    name === "num_ctx" &&
    contextLength !== null &&
    contextLength !== undefined &&
    parsed > contextLength
  ) {
    return `Cannot exceed the model's context length of ${contextLength}`;
  }
  return true;
}

/**
 * Model row → form values. Inverse of {@link buildConfiguredParameters}; the
 * pair must round-trip, or reopening the dialog silently rewrites the saved
 * configuration.
 */
export function getConfiguredParameterDefaults(
  model: ConfiguredParametersModel,
): ConfiguredParametersFormValues {
  const cp = model.configuredParameters;
  if (!cp) return { ...EMPTY_CONFIGURED_PARAMETERS };
  const numToStr = (v: number | null | undefined) =>
    v === null || v === undefined ? "" : String(v);
  return {
    num_ctx: numToStr(cp.num_ctx),
    num_predict: numToStr(cp.num_predict),
    top_k: numToStr(cp.top_k),
    top_p: numToStr(cp.top_p),
    repeat_penalty: numToStr(cp.repeat_penalty),
    temperature: numToStr(cp.temperature),
    stop: cp.stop?.join("\n") ?? "",
    reasoning_effort: cp.reasoning_effort ?? "",
  };
}

/**
 * Parse the string-typed form fields into a ConfiguredParameters payload.
 * Empty fields are omitted so they inherit Ollama's own default; an entirely
 * empty form clears the override (null).
 *
 * The update route replaces `configuredParameters` wholesale rather than
 * merging, which is what makes "clear a field" work — and also what makes a
 * dropped field destructive. Field-level validation therefore has to run before
 * this: an unparseable value must never reach here and quietly vanish.
 *
 * `stop` is newline-delimited. Comma-delimiting split any stop sequence
 * containing a comma in two on the next unrelated save.
 *
 * `persisted` carries forward fields the form no longer renders — today just
 * `seed`. Because the route replaces the object wholesale, omitting it here
 * would delete a saved seed the moment anything else was edited.
 */
export function buildConfiguredParameters(
  values: ConfiguredParametersFormValues,
  persisted?: ConfiguredParametersBody,
): ConfiguredParametersBody {
  const result: NonNullable<ConfiguredParametersBody> = {};
  const num = (s: string): number | undefined => {
    const trimmed = s.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  };

  const numCtx = num(values.num_ctx);
  if (numCtx !== undefined) result.num_ctx = numCtx;
  const numPredict = num(values.num_predict);
  if (numPredict !== undefined) result.num_predict = numPredict;
  const topK = num(values.top_k);
  if (topK !== undefined) result.top_k = topK;
  const topP = num(values.top_p);
  if (topP !== undefined) result.top_p = topP;
  const repeatPenalty = num(values.repeat_penalty);
  if (repeatPenalty !== undefined) result.repeat_penalty = repeatPenalty;
  const temperature = num(values.temperature);
  if (temperature !== undefined) result.temperature = temperature;
  // Only blank lines are dropped. Trimming each line would silently rewrite a
  // stop sequence whose trailing space is the point of it ("Human: ").
  const stop = values.stop.split("\n").filter((line) => line.trim().length > 0);
  if (stop.length > 0) result.stop = stop;
  if (values.reasoning_effort)
    result.reasoning_effort = values.reasoning_effort;

  // Carried forward only alongside something else. `seed` has no form field, so
  // writing it unconditionally made an otherwise-emptied form return `{seed}`
  // instead of null — leaving no way to clear a saved seed through the UI.
  if (
    Object.keys(result).length > 0 &&
    persisted?.seed !== undefined &&
    persisted.seed !== null
  ) {
    result.seed = persisted.seed;
  }

  return Object.keys(result).length > 0 ? result : null;
}

/** How a reasoning effort level reads in the model dialog. */
export const REASONING_EFFORT_LABELS: Record<ReasoningEffortLevel, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

/** The subset of a model row {@link resolveDisplayContextLength} reads. */
type DisplayContextLengthModel = {
  contextLength?: number | null;
  customContextLength?: number | null;
  effectiveContextLength?: number | null;
};

/**
 * Pick the context window to show for a model.
 *
 * `contextLength` is the model's architectural window and remains the ceiling
 * `num_ctx` is validated against, so it is not what to display: an Ollama
 * Modelfile or a configured `num_ctx` can cap the window far below it, and the
 * chat context ring already shows that enforced value. Showing the
 * architectural number here would over-promise and make the two screens
 * disagree.
 *
 * An admin-set `customContextLength` takes the architectural slot: it exists
 * precisely because the provider's number is missing or wrong, so the Modelfile
 * comparison below has to be made against the value the admin stated.
 *
 * `isCapped` is true only when both numbers are known and the enforced window
 * is smaller — the case worth explaining to the user.
 */
export function resolveDisplayContextLength(model: DisplayContextLengthModel): {
  display: number | null;
  architectural: number | null;
  isCapped: boolean;
  isCustom: boolean;
} {
  const custom = model.customContextLength ?? null;
  const architectural = custom ?? model.contextLength ?? null;
  const effective = model.effectiveContextLength ?? null;
  return {
    display: effective ?? architectural,
    architectural,
    isCapped:
      effective !== null && architectural !== null && effective < architectural,
    isCustom: custom !== null,
  };
}

/**
 * Pick the max-output-tokens figure to show for a model: the admin override
 * when set, otherwise the provider-reported limit. Mirrors the backend's
 * `ModelModel.resolveEffectiveOutputLength`, which is what an agent turn
 * actually asks the provider for.
 */
export function resolveDisplayOutputLength(model: {
  outputLength?: number | null;
  customOutputLength?: number | null;
}): { display: number | null; isCustom: boolean } {
  const custom = model.customOutputLength ?? null;
  return {
    display: custom ?? model.outputLength ?? null,
    isCustom: custom !== null,
  };
}

/**
 * Validate an admin-set token limit (context window / max output tokens) in the
 * shape react-hook-form's `rules.validate` expects. Empty clears the override
 * and falls back to whatever the provider reported, so it is always valid.
 *
 * Mirrors the backend's `CustomModelTokenLimitSchema` — without a client-side
 * rule a typo comes back as a bare 400 that reads like a failed save.
 */
export function validateCustomTokenLimit(value: string): true | string {
  const trimmed = value.trim();
  if (!trimmed) return true;

  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return "Must be a number";
  if (!Number.isInteger(parsed)) return "Must be a whole number of tokens";
  if (parsed < 1) return "Must be 1 or greater";
  if (parsed > MAX_CUSTOM_MODEL_TOKEN_LIMIT) {
    return `Must be ${MAX_CUSTOM_MODEL_TOKEN_LIMIT.toLocaleString()} or less`;
  }
  return true;
}

/**
 * Parse an admin-set token limit field into its payload value. Empty means
 * "clear the override" (null), which is what makes the provider's own number
 * reachable again after one has been set.
 *
 * Returns null for unparseable input too, so this must run behind
 * {@link validateCustomTokenLimit} — never on its own.
 */
export function parseCustomTokenLimit(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export type ModelsPageAvailableApiKey = {
  readonly id: string;
  readonly provider: string;
};

export type ModelsPageFilterableModel = {
  modelId: string;
  description?: string | null;
  provider: string;
  apiKeys: readonly { id: string }[];
  embeddingDimensions: number | null;
  outputModalities?: readonly string[] | null;
  isFree: boolean;
  isBest?: boolean | null;
  priceSource?: string;
  pricePerMillionInput?: string | null;
  pricePerMillionOutput?: string | null;
  mediaPricing?: unknown;
};

/**
 * Whether a model has no price of its own, so its requests are charged at the
 * default estimate (or, with no estimate, recorded at $0). A self-hosted
 * model whose default is free is priced; a media model is charged by its
 * media rates.
 */
export function isUnpricedModel(model: {
  priceSource?: string;
  pricePerMillionInput?: string | null;
  pricePerMillionOutput?: string | null;
  mediaPricing?: unknown;
}): boolean {
  if (model.priceSource !== "default" || model.mediaPricing) return false;
  const free = (price: string | null | undefined) =>
    price != null && Number(price) === 0;
  return !(
    free(model.pricePerMillionInput) && free(model.pricePerMillionOutput)
  );
}

/**
 * Whether this model row is the one the knowledge base resolves for embeddings:
 * the org's configured embedding model ID under the embedding API key's
 * provider. While that holds, its embedding configuration is locked (changes
 * must go through the drop-embedding flow in Knowledge settings); the backend
 * enforces the same lock.
 */
export function isKnowledgeBaseEmbeddingModel(params: {
  model: { modelId: string; provider: string };
  embeddingModel: string | null | undefined;
  embeddingChatApiKeyId: string | null | undefined;
  availableApiKeys: readonly ModelsPageAvailableApiKey[];
}): boolean {
  const { model, embeddingModel, embeddingChatApiKeyId, availableApiKeys } =
    params;
  if (!embeddingModel || !embeddingChatApiKeyId) {
    return false;
  }
  const embeddingKeyProvider = availableApiKeys.find(
    (key) => key.id === embeddingChatApiKeyId,
  )?.provider;
  return (
    embeddingModel === model.modelId && embeddingKeyProvider === model.provider
  );
}

export function canFilterFreeModelsForApiKey(params: {
  availableApiKeys: readonly ModelsPageAvailableApiKey[];
  apiKeyFilter: string;
}): boolean {
  const { availableApiKeys, apiKeyFilter } = params;

  if (apiKeyFilter === "all") {
    return availableApiKeys.some((key) => key.provider === "openrouter");
  }

  const selectedApiKey = availableApiKeys.find(
    (key) => key.id === apiKeyFilter,
  );
  return selectedApiKey?.provider === "openrouter";
}

export function filterModelsForPage<
  T extends ModelsPageFilterableModel,
>(params: {
  models: readonly T[];
  search: string;
  apiKeyFilter: string;
  modelTypeFilter: ModelsPageModelTypeFilter;
  canFilterFreeModels: boolean;
  pricingFilter?: ModelsPagePricingFilter;
  /** Requests per model id in the recent window, for the `used` filter. */
  recentRequests?: ReadonlyMap<string, number>;
}): T[] {
  const {
    models,
    search,
    apiKeyFilter,
    modelTypeFilter,
    canFilterFreeModels,
    pricingFilter = "all",
    recentRequests,
  } = params;
  let result = models;

  if (search) {
    // Marketing names and API ids often differ only in word separators.
    const normalize = (value: string) =>
      value.toLowerCase().replace(/[\s_-]+/g, "");
    const query = normalize(search);
    result = result.filter(
      (model) =>
        normalize(model.modelId).includes(query) ||
        (model.description && normalize(model.description).includes(query)),
    );
  }
  if (apiKeyFilter !== "all") {
    result = result.filter((model) =>
      model.apiKeys.some((key) => key.id === apiKeyFilter),
    );
  }
  // A decision model answers typed questions with probabilities (the
  // `decisions` output); one with no text output is not a chat model.
  const decides = (model: T) =>
    model.outputModalities?.includes("decisions") ?? false;
  const decidesOnly = (model: T) =>
    decides(model) && !model.outputModalities?.includes("text");
  if (modelTypeFilter === "embedding") {
    result = result.filter((model) => model.embeddingDimensions !== null);
  } else if (modelTypeFilter === "chat") {
    result = result.filter(
      (model) => model.embeddingDimensions === null && !decidesOnly(model),
    );
  } else if (modelTypeFilter === "decisions") {
    result = result.filter(decides);
  }
  if (pricingFilter === "free" && canFilterFreeModels) {
    result = result.filter((model) => model.isFree);
  }
  if (pricingFilter === "unpriced" || pricingFilter === "used") {
    result = result.filter(isUnpricedModel);
  }
  if (pricingFilter === "used") {
    result = result.filter(
      (model) => (recentRequests?.get(model.modelId) ?? 0) > 0,
    );
  }

  return [...result].sort(
    (a, b) =>
      a.provider.localeCompare(b.provider) || compareModelsForDisplay(a, b),
  );
}

/**
 * Whether a model's display name says something its ID does not, so it is
 * worth showing beside it. "Claude Sonnet 5.5" adds nothing to
 * `claude-sonnet-5-5`, nor "Claude Haiku 3" to `claude-3-haiku-20240307`;
 * "Auto Router" does to `openrouter/auto`.
 */
export function displayNameAddsToModelId(
  modelId: string,
  displayName: string,
): boolean {
  const words = (value: string) =>
    value
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
  const idWords = words(modelId);
  const nameWords = words(displayName);
  if (nameWords.length === 0) return false;
  if (idWords.join("").includes(nameWords.join(""))) return false;
  const idWordSet = new Set(idWords);
  return !nameWords.every((word) => idWordSet.has(word));
}
