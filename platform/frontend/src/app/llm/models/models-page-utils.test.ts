// @vitest-environment node
import {
  MAX_CONFIGURABLE_NUM_CTX,
  MAX_CUSTOM_MODEL_TOKEN_LIMIT,
  SUPPORTED_EMBEDDING_DIMENSIONS,
} from "@archestra/shared";
import { describe, expect, it } from "vitest";
import {
  buildConfiguredParameters,
  canFilterFreeModelsForApiKey,
  displayNameAddsToModelId,
  EMPTY_CONFIGURED_PARAMETERS,
  filterModelsForPage,
  getConfiguredParameterDefaults,
  getEmbeddingDimensionsString,
  getEmbeddingDimensionsValue,
  isKnowledgeBaseEmbeddingModel,
  type ModelsPageAvailableApiKey,
  type ModelsPageFilterableModel,
  parseCustomTokenLimit,
  resolveDisplayContextLength,
  resolveDisplayOutputLength,
  validateConfiguredParameter,
  validateCustomTokenLimit,
} from "./models-page-utils";

const availableApiKeys = [
  { id: "openrouter-key", provider: "openrouter" },
  { id: "openai-key", provider: "openai" },
] as const satisfies readonly ModelsPageAvailableApiKey[];

const models = [
  {
    modelId: "openrouter/free",
    provider: "openrouter",
    apiKeys: [{ id: "openrouter-key" }],
    embeddingDimensions: null,
    isFree: true,
  },
  {
    modelId: "openrouter/paid",
    provider: "openrouter",
    apiKeys: [{ id: "openrouter-key" }],
    embeddingDimensions: null,
    isFree: false,
  },
  {
    modelId: "gpt-4o",
    provider: "openai",
    apiKeys: [{ id: "openai-key" }],
    embeddingDimensions: null,
    isFree: false,
  },
] as const satisfies readonly ModelsPageFilterableModel[];

describe("canFilterFreeModelsForApiKey", () => {
  it("allows the free-model filter only for all models with OpenRouter or a selected OpenRouter key", () => {
    expect(
      canFilterFreeModelsForApiKey({
        availableApiKeys,
        apiKeyFilter: "all",
      }),
    ).toBe(true);
    expect(
      canFilterFreeModelsForApiKey({
        availableApiKeys,
        apiKeyFilter: "openrouter-key",
      }),
    ).toBe(true);
    expect(
      canFilterFreeModelsForApiKey({
        availableApiKeys,
        apiKeyFilter: "openai-key",
      }),
    ).toBe(false);
    expect(
      canFilterFreeModelsForApiKey({
        availableApiKeys,
        apiKeyFilter: "unknown-key",
      }),
    ).toBe(false);
  });
});

describe("filterModelsForPage", () => {
  it("does not apply a stale free-model filter to a selected non-OpenRouter API key", () => {
    const canFilterFreeModels = canFilterFreeModelsForApiKey({
      availableApiKeys,
      apiKeyFilter: "openai-key",
    });

    const result = filterModelsForPage({
      models,
      search: "",
      apiKeyFilter: "openai-key",
      modelTypeFilter: "all",
      pricingFilter: "free",
      canFilterFreeModels,
    });

    expect(result.map((model) => model.modelId)).toEqual(["gpt-4o"]);
  });

  it("applies the free-model filter to a selected OpenRouter API key", () => {
    const canFilterFreeModels = canFilterFreeModelsForApiKey({
      availableApiKeys,
      apiKeyFilter: "openrouter-key",
    });

    const result = filterModelsForPage({
      models,
      search: "",
      apiKeyFilter: "openrouter-key",
      modelTypeFilter: "all",
      pricingFilter: "free",
      canFilterFreeModels,
    });

    expect(result.map((model) => model.modelId)).toEqual(["openrouter/free"]);
  });
});

describe("unpriced models", () => {
  const row = (
    modelId: string,
    pricing: Partial<ModelsPageFilterableModel>,
  ): ModelsPageFilterableModel => ({
    modelId,
    provider: "openai",
    apiKeys: [],
    embeddingDimensions: null,
    isFree: false,
    priceSource: "default",
    pricePerMillionInput: "50.00",
    pricePerMillionOutput: "50.00",
    mediaPricing: null,
    ...pricing,
  });
  const catalog = [
    row("estimated", {}),
    row("estimated-unused", {}),
    // A vLLM model with no rates has no estimate either.
    row("unknown-rates", {
      pricePerMillionInput: null,
      pricePerMillionOutput: null,
    }),
    // Self-hosted models default to free, which is their real price.
    row("self-hosted", {
      pricePerMillionInput: "0.00",
      pricePerMillionOutput: "0.00",
    }),
    row("synced", { priceSource: "models_dev" }),
    row("custom-zero", {
      priceSource: "custom",
      pricePerMillionInput: "0",
      pricePerMillionOutput: "0",
    }),
    // Media models are charged by their media rates, not token prices.
    row("image", { mediaPricing: { kind: "image" } }),
  ];
  const filter = (
    pricingFilter: "all" | "unpriced" | "used",
    recentRequests?: Map<string, number>,
  ) =>
    filterModelsForPage({
      models: catalog,
      search: "",
      apiKeyFilter: "all",
      modelTypeFilter: "all",
      canFilterFreeModels: false,
      pricingFilter,
      recentRequests,
    }).map((model) => model.modelId);

  it("finds the models priced at the default estimate or at no rate", () => {
    expect(filter("unpriced")).toEqual([
      "estimated",
      "estimated-unused",
      "unknown-rates",
    ]);
  });

  it("narrows to unpriced models that served requests", () => {
    expect(
      filter(
        "used",
        new Map([
          ["estimated", 12],
          ["estimated-unused", 0],
          ["synced", 40],
        ]),
      ),
    ).toEqual(["estimated"]);
  });

  it("keeps every model without a pricing filter", () => {
    expect(filter("all")).toHaveLength(catalog.length);
  });
});

describe("configured parameters round-trip", () => {
  it("survives defaults -> build -> defaults unchanged", () => {
    const saved = {
      num_ctx: 8192,
      num_predict: 1024,
      top_k: 40,
      top_p: 0.9,
      repeat_penalty: 1.1,
      temperature: 0.7,
      seed: 42,
      stop: ["END", "STOP"],
      reasoning_effort: "medium" as const,
    };

    const formValues = getConfiguredParameterDefaults({
      configuredParameters: saved,
    });
    const rebuilt = buildConfiguredParameters(formValues, saved);

    // The update route replaces configuredParameters wholesale, so any field
    // these two disagree on is silently dropped the next time the dialog is
    // opened and saved.
    expect(rebuilt).toEqual(saved);
  });

  it("preserves a persisted seed the form no longer renders", () => {
    // `seed` was removed from the dialog, but the route replaces the object
    // wholesale — without carrying it through, editing the temperature would
    // silently delete a seed an admin set earlier.
    const saved = { temperature: 0.7, seed: 42 };

    const rebuilt = buildConfiguredParameters(
      getConfiguredParameterDefaults({ configuredParameters: saved }),
      saved,
    );

    expect(rebuilt).toEqual(saved);
  });

  it("does not invent a seed when none was persisted", () => {
    expect(
      buildConfiguredParameters(
        getConfiguredParameterDefaults({ configuredParameters: { top_k: 40 } }),
        { top_k: 40 },
      ),
    ).toEqual({ top_k: 40 });
  });

  it("preserves a stop sequence containing a comma", () => {
    const saved = { stop: ["Human:, please", "END"] };

    const rebuilt = buildConfiguredParameters(
      getConfiguredParameterDefaults({ configuredParameters: saved }),
    );

    // Comma-delimiting split this in two on any unrelated save, so generations
    // ran past where they should have stopped.
    expect(rebuilt).toEqual(saved);
  });

  it("keeps falsy numeric values through the round-trip", () => {
    const saved = { temperature: 0, top_p: 0, seed: 0, top_k: 0 };

    expect(
      buildConfiguredParameters(
        getConfiguredParameterDefaults({ configuredParameters: saved }),
        saved,
      ),
    ).toEqual(saved);
  });

  it("clears the override when every field is empty", () => {
    expect(buildConfiguredParameters(EMPTY_CONFIGURED_PARAMETERS)).toBeNull();
    expect(
      getConfiguredParameterDefaults({ configuredParameters: null }),
    ).toEqual(EMPTY_CONFIGURED_PARAMETERS);
  });

  it("clears a persisted seed when the form is emptied", () => {
    // The seed carry-forward is for edits alongside other fields. Applying it
    // unconditionally returned `{seed}` for an emptied form, so a saved seed
    // could never be removed through the UI.
    expect(
      buildConfiguredParameters(EMPTY_CONFIGURED_PARAMETERS, { seed: 42 }),
    ).toBeNull();
  });

  it("preserves whitespace inside a stop sequence", () => {
    // The trailing space is what makes "Human: " match; trimming each line
    // silently rewrote the sequence on every unrelated save.
    const saved = { stop: ["Human: ", "  indented"] };

    expect(
      buildConfiguredParameters(
        getConfiguredParameterDefaults({ configuredParameters: saved }),
      ),
    ).toEqual(saved);
  });
});

describe("validateConfiguredParameter", () => {
  it("accepts an empty field so the value is inherited", () => {
    expect(validateConfiguredParameter({ name: "num_ctx", value: "" })).toBe(
      true,
    );
    expect(
      validateConfiguredParameter({ name: "temperature", value: "  " }),
    ).toBe(true);
  });

  it("rejects unparseable input instead of dropping the field", () => {
    // buildConfiguredParameters omits anything non-finite, and the update route
    // replaces the object wholesale — so an unvalidated "0.7x" typed over a
    // saved temperature would delete it and still report success.
    expect(
      validateConfiguredParameter({ name: "temperature", value: "0.7x" }),
    ).toBe("Must be a number");
    expect(validateConfiguredParameter({ name: "top_k", value: "--3" })).toBe(
      "Must be a number",
    );
  });

  it("caps num_ctx at the backend backstop even without a context length", () => {
    // The per-row `contextLength` check is skipped when it is null — the common
    // case for a freshly pulled Ollama model — so without this bound the value
    // reached the backend and came back as a bare 400 with no field message.
    expect(
      validateConfiguredParameter({
        name: "num_ctx",
        value: "20000000",
        contextLength: null,
      }),
    ).toBe(`Must be ${MAX_CONFIGURABLE_NUM_CTX} or less`);
  });

  it("mirrors the backend bounds", () => {
    expect(validateConfiguredParameter({ name: "top_p", value: "2" })).toBe(
      "Must be 1 or less",
    );
    expect(validateConfiguredParameter({ name: "top_p", value: "0.9" })).toBe(
      true,
    );
    expect(validateConfiguredParameter({ name: "num_ctx", value: "0" })).toBe(
      "Must be 1 or greater",
    );
    expect(
      validateConfiguredParameter({ name: "num_ctx", value: "8192.5" }),
    ).toBe("Must be a whole number");
    expect(validateConfiguredParameter({ name: "top_k", value: "1.5" })).toBe(
      "Must be a whole number",
    );
    expect(
      validateConfiguredParameter({ name: "num_predict", value: "-1" }),
    ).toBe(true);
    expect(
      validateConfiguredParameter({ name: "num_predict", value: "-3" }),
    ).toBe("Must be -2 or greater");
  });

  it("caps num_ctx at the model's context length", () => {
    expect(
      validateConfiguredParameter({
        name: "num_ctx",
        value: "1310720",
        contextLength: 131072,
      }),
    ).toBe("Cannot exceed the model's context length of 131072");
    expect(
      validateConfiguredParameter({
        name: "num_ctx",
        value: "131072",
        contextLength: 131072,
      }),
    ).toBe(true);
    // An unknown context length cannot constrain anything.
    expect(
      validateConfiguredParameter({
        name: "num_ctx",
        value: "1310720",
        contextLength: null,
      }),
    ).toBe(true);
  });
});

describe("resolveDisplayContextLength", () => {
  it("shows the enforced window and flags it as capped", () => {
    // qwen3-8k: a 262K-capable model whose Modelfile pins num_ctx to 8192.
    expect(
      resolveDisplayContextLength({
        contextLength: 262144,
        effectiveContextLength: 8192,
      }),
    ).toEqual({
      display: 8192,
      architectural: 262144,
      isCapped: true,
      isCustom: false,
    });
  });

  it("does not flag a model running at its architectural window", () => {
    expect(
      resolveDisplayContextLength({
        contextLength: 262144,
        effectiveContextLength: 262144,
      }),
    ).toEqual({
      display: 262144,
      architectural: 262144,
      isCapped: false,
      isCustom: false,
    });
  });

  it("falls back to the architectural value when none was resolved", () => {
    // Providers other than Ollama never carry an effective value.
    expect(
      resolveDisplayContextLength({
        contextLength: 200000,
        effectiveContextLength: null,
      }),
    ).toEqual({
      display: 200000,
      architectural: 200000,
      isCapped: false,
      isCustom: false,
    });
  });

  it("shows an enforced window even when the architectural one is unknown", () => {
    // Nothing to compare against, so the gap cannot be claimed.
    expect(
      resolveDisplayContextLength({
        contextLength: null,
        effectiveContextLength: 8192,
      }),
    ).toEqual({
      display: 8192,
      architectural: null,
      isCapped: false,
      isCustom: false,
    });
  });

  it("reports nothing when neither value is known", () => {
    expect(resolveDisplayContextLength({})).toEqual({
      display: null,
      architectural: null,
      isCapped: false,
      isCustom: false,
    });
  });

  it("shows an admin-set window on a model the provider reports nothing for", () => {
    // The row a proxy request created: no catalog entry, so the override is the
    // only window there is.
    expect(
      resolveDisplayContextLength({
        contextLength: null,
        customContextLength: 128000,
        effectiveContextLength: 128000,
      }),
    ).toEqual({
      display: 128000,
      architectural: 128000,
      isCapped: false,
      isCustom: true,
    });
  });

  it("compares a Modelfile cap against the admin-set window, not the provider's", () => {
    // The override exists because the provider's number is wrong, so claiming
    // "supports 262144, capped at 8192" would quote the value being corrected.
    expect(
      resolveDisplayContextLength({
        contextLength: 262144,
        customContextLength: 32768,
        effectiveContextLength: 8192,
      }),
    ).toEqual({
      display: 8192,
      architectural: 32768,
      isCapped: true,
      isCustom: true,
    });
  });
});

describe("resolveDisplayOutputLength", () => {
  it("prefers the admin override over the provider's limit", () => {
    expect(
      resolveDisplayOutputLength({
        outputLength: 4096,
        customOutputLength: 32000,
      }),
    ).toEqual({ display: 32000, isCustom: true });
  });

  it("falls back to the provider's limit", () => {
    expect(
      resolveDisplayOutputLength({
        outputLength: 4096,
        customOutputLength: null,
      }),
    ).toEqual({ display: 4096, isCustom: false });
  });

  it("reports nothing when neither is known", () => {
    expect(resolveDisplayOutputLength({})).toEqual({
      display: null,
      isCustom: false,
    });
  });
});

describe("custom token limits", () => {
  it("accepts an empty field as clearing the override", () => {
    expect(validateCustomTokenLimit("")).toBe(true);
    expect(validateCustomTokenLimit("   ")).toBe(true);
    expect(parseCustomTokenLimit("")).toBeNull();
  });

  it("rejects what the update route would reject", () => {
    // Each of these came back as a bare 400 before the form mirrored the rule.
    expect(validateCustomTokenLimit("abc")).toBe("Must be a number");
    expect(validateCustomTokenLimit("1.5")).toBe(
      "Must be a whole number of tokens",
    );
    expect(validateCustomTokenLimit("0")).toBe("Must be 1 or greater");
    expect(validateCustomTokenLimit("-8192")).toBe("Must be 1 or greater");
    expect(
      validateCustomTokenLimit(String(MAX_CUSTOM_MODEL_TOKEN_LIMIT + 1)),
    ).toContain("or less");
  });

  it("accepts a whole number of tokens up to the ceiling", () => {
    expect(validateCustomTokenLimit("128000")).toBe(true);
    expect(parseCustomTokenLimit(" 128000 ")).toBe(128000);
    expect(validateCustomTokenLimit(String(MAX_CUSTOM_MODEL_TOKEN_LIMIT))).toBe(
      true,
    );
  });
});

describe("isKnowledgeBaseEmbeddingModel", () => {
  const embeddingApiKeys = [
    { id: "gemini-key", provider: "gemini" },
    { id: "openrouter-key", provider: "openrouter" },
  ] as const satisfies readonly ModelsPageAvailableApiKey[];

  it("locks the model the org's embedding config resolves to", () => {
    expect(
      isKnowledgeBaseEmbeddingModel({
        model: { modelId: "gemini-embedding-001", provider: "gemini" },
        embeddingModel: "gemini-embedding-001",
        embeddingChatApiKeyId: "gemini-key",
        availableApiKeys: embeddingApiKeys,
      }),
    ).toBe(true);
  });

  it("does not lock a same-ID model under a different provider", () => {
    expect(
      isKnowledgeBaseEmbeddingModel({
        model: { modelId: "gemini-embedding-001", provider: "openrouter" },
        embeddingModel: "gemini-embedding-001",
        embeddingChatApiKeyId: "gemini-key",
        availableApiKeys: embeddingApiKeys,
      }),
    ).toBe(false);
  });

  it("does not lock anything when no embedding config is set", () => {
    expect(
      isKnowledgeBaseEmbeddingModel({
        model: { modelId: "gemini-embedding-001", provider: "gemini" },
        embeddingModel: null,
        embeddingChatApiKeyId: null,
        availableApiKeys: embeddingApiKeys,
      }),
    ).toBe(false);
  });
});

describe("embedding dimensions select value", () => {
  it.each(SUPPORTED_EMBEDDING_DIMENSIONS)(
    "round-trips %i through the select",
    (dimension) => {
      const value = getEmbeddingDimensionsString(dimension);
      expect(value).toBe(`${dimension}`);
      expect(getEmbeddingDimensionsValue(value)).toBe(dimension);
    },
  );

  it("reads an empty select as not an embedding model", () => {
    expect(getEmbeddingDimensionsValue("")).toBeNull();
  });
});

describe("displayNameAddsToModelId", () => {
  it.each([
    ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
    ["claude-3-haiku-20240307", "Claude Haiku 3"],
    ["anthropic/claude-sonnet-4.5", "Anthropic: Claude Sonnet 4.5"],
    [
      "us.meta.llama4-maverick-17b-instruct-v1:0",
      "Llama 4 Maverick 17B Instruct",
    ],
    ["gpt-4o", "GPT-4o"],
  ])("leaves out %s's name %s", (modelId, name) => {
    expect(displayNameAddsToModelId(modelId, name)).toBe(false);
  });

  it.each([
    ["openrouter/auto", "Auto Router"],
    ["mistral-large-2512", "Mistral Large 3"],
    ["amazon.titan-embed-text-v2:0", "Titan Text Embeddings V2"],
  ])("shows %s's name %s", (modelId, name) => {
    expect(displayNameAddsToModelId(modelId, name)).toBe(true);
  });
});
