import { describe, expect, test } from "vitest";
import {
  getAgentRuntimeDefaultModelCompatibility,
  runtimeRequestsClaudeSubscription,
  runtimeSupportsClaudeSubscription,
} from "./agent-catalog-images";
import {
  anthropicEffortForThinkingEffort,
  anthropicSupportsThinkingEffort,
  anthropicThinksByDefault,
  findTierDefault,
  getAgentRuntimeAllowedProtocols,
  getAgentRuntimeDefaultModelFit,
  getAgentRuntimeModelCompatibility,
  getAgentRuntimeProviderCompatibility,
  getProvidersWithOptionalApiKey,
  isClaudeCodeRuntimeCommand,
  isClaudeOnBedrock,
  isClaudeOnGithubCopilot,
  isCodexRuntimeCommand,
  isCopilotRuntimeCommand,
  isGrokRuntimeCommand,
  isKimiRuntimeCommand,
  isProviderApiKeyOptional,
  isSelfHostedProvider,
  isSmallModel,
  lacksOpenAiChatCompletions,
  modelLacksChatCompletions,
  modelRequiresResponsesApi,
  providerDisplayNames,
  providerSearchTerms,
  requiresOpenAiResponsesApi,
  resolveClaudeContextVariant,
  SMALL_MODEL_MAX_PARAMETERS,
  startingClaudeAuthentication,
  stripClaudeContextVariantSuffix,
  withClaudeAccountItRuns,
} from "./model-constants";

describe("anthropicThinksByDefault", () => {
  test("matches models whose thinking is always on, including dated snapshots", () => {
    expect(anthropicThinksByDefault("claude-opus-5")).toBe(true);
    expect(anthropicThinksByDefault("claude-opus-5-20260724")).toBe(true);
    expect(anthropicThinksByDefault("claude-sonnet-5")).toBe(true);
    expect(anthropicThinksByDefault("claude-sonnet-5-20250929")).toBe(true);
    expect(anthropicThinksByDefault("claude-fable-5")).toBe(true);
    expect(anthropicThinksByDefault("claude-mythos-5")).toBe(true);
    expect(anthropicThinksByDefault("claude-mythos-preview")).toBe(true);
  });

  test("excludes models where thinking is off until requested", () => {
    // Opus 4.8/4.7 hide thinking text too (`display` defaults to "omitted"),
    // but thinking itself is off by default there — requesting it would add
    // cost, so they are deliberately not matched.
    expect(anthropicThinksByDefault("claude-opus-4-8")).toBe(false);
    expect(anthropicThinksByDefault("claude-opus-4-7")).toBe(false);
    // Nearest substring neighbor of the "opus-5" marker — must not match.
    expect(anthropicThinksByDefault("claude-opus-4-5-20251101")).toBe(false);
    expect(anthropicThinksByDefault("claude-sonnet-4-6")).toBe(false);
    expect(anthropicThinksByDefault("claude-sonnet-4-5")).toBe(false);
    expect(anthropicThinksByDefault("claude-3-5-haiku-20241022")).toBe(false);
  });
});

describe("anthropicSupportsThinkingEffort", () => {
  test("offers a depth on models that already reason", () => {
    expect(anthropicSupportsThinkingEffort("claude-opus-5")).toBe(true);
    expect(anthropicSupportsThinkingEffort("claude-sonnet-5")).toBe(true);
    expect(anthropicSupportsThinkingEffort("claude-fable-5")).toBe(true);
    expect(anthropicSupportsThinkingEffort("claude-mythos-5")).toBe(true);
  });

  test("offers none where a depth would mean switching thinking on", () => {
    // These accept output_config.effort but keep thinking off until asked, so a
    // depth would move token spend without producing any reasoning.
    expect(anthropicSupportsThinkingEffort("claude-opus-4-8")).toBe(false);
    expect(anthropicSupportsThinkingEffort("claude-opus-4-7")).toBe(false);
    expect(anthropicSupportsThinkingEffort("claude-opus-4-6")).toBe(false);
    expect(anthropicSupportsThinkingEffort("claude-sonnet-4-6")).toBe(false);
  });

  test("offers none where the field is rejected outright", () => {
    expect(anthropicSupportsThinkingEffort("claude-sonnet-4-5")).toBe(false);
    expect(anthropicSupportsThinkingEffort("claude-haiku-4-5")).toBe(false);
    expect(anthropicSupportsThinkingEffort("claude-3-5-haiku-20241022")).toBe(
      false,
    );
  });
});

describe("anthropicEffortForThinkingEffort", () => {
  test.each(["low", "medium", "high"] as const)(
    "%s maps to itself, because the null default carries 'unchanged' instead",
    (effort) => {
      // Anthropic's own default is `high`, but a conversation nobody has
      // touched has no depth and never reaches here — so the levels mean what
      // they say rather than being shifted to keep one standing in for it.
      expect(anthropicEffortForThinkingEffort("claude-opus-5", effort)).toBe(
        effort,
      );
    },
  );

  test("sends nothing for a model without a selectable depth", () => {
    expect(
      anthropicEffortForThinkingEffort("claude-sonnet-4-5", "high"),
    ).toBeNull();
    expect(
      anthropicEffortForThinkingEffort("claude-opus-4-8", "low"),
    ).toBeNull();
  });
});

describe("requiresOpenAiResponsesApi", () => {
  test("matches pro reasoning models, including dated snapshots", () => {
    expect(requiresOpenAiResponsesApi("gpt-5.5-pro")).toBe(true);
    expect(requiresOpenAiResponsesApi("gpt-5.5-pro-2026-01-01")).toBe(true);
    expect(requiresOpenAiResponsesApi("o3-pro")).toBe(true);
  });

  test("matches the gpt-5.6 family, whose function tools require the Responses API", () => {
    expect(requiresOpenAiResponsesApi("gpt-5.6-sol")).toBe(true);
    expect(requiresOpenAiResponsesApi("gpt-5.6-terra")).toBe(true);
    expect(requiresOpenAiResponsesApi("gpt-5.6-luna")).toBe(true);
    expect(requiresOpenAiResponsesApi("gpt-5.6")).toBe(true);
    expect(requiresOpenAiResponsesApi("gpt-5.6-sol-2026-07-09")).toBe(true);
    expect(requiresOpenAiResponsesApi("openai/gpt-5.6-sol")).toBe(true);
  });

  test("matches the gpt-6 family, including point releases", () => {
    expect(requiresOpenAiResponsesApi("gpt-6")).toBe(true);
    expect(requiresOpenAiResponsesApi("gpt-6-luna")).toBe(true);
    expect(requiresOpenAiResponsesApi("gpt-6-sol")).toBe(true);
    expect(requiresOpenAiResponsesApi("gpt-6-astra")).toBe(true);
    expect(requiresOpenAiResponsesApi("gpt-6.1-sol")).toBe(true);
    expect(requiresOpenAiResponsesApi("gpt-6.1-terra")).toBe(true);
    expect(requiresOpenAiResponsesApi("gpt-6-sol-2026-09-01")).toBe(true);
    expect(requiresOpenAiResponsesApi("openai/gpt-6.1-sol")).toBe(true);
  });

  test("matches Codex models and their variants", () => {
    expect(requiresOpenAiResponsesApi("gpt-5.3-codex")).toBe(true);
    expect(requiresOpenAiResponsesApi("gpt-5.2-codex-mini")).toBe(true);
    expect(requiresOpenAiResponsesApi("gpt-5.2-codex-2025-11-13")).toBe(true);
    expect(requiresOpenAiResponsesApi("openai/gpt-5.1-codex-max")).toBe(true);
  });

  test("does not match chat-completions models", () => {
    expect(requiresOpenAiResponsesApi("gpt-5.5")).toBe(false);
    expect(requiresOpenAiResponsesApi("gpt-4o")).toBe(false);
    expect(requiresOpenAiResponsesApi("babbage-002")).toBe(false);
    expect(requiresOpenAiResponsesApi("gpt-5.61")).toBe(false);
    expect(requiresOpenAiResponsesApi("gpt-60")).toBe(false);
    expect(requiresOpenAiResponsesApi("gpt-5.3-codexical")).toBe(false);
  });
});

describe("modelLacksChatCompletions and modelRequiresResponsesApi", () => {
  const model = (
    provider: string,
    modelId: string,
    supportedEndpoints: string[] | null = null,
  ) => ({ provider, modelId, supportedEndpoints });

  test.each([
    // No chat-completions endpoint at all.
    [model("openai", "gpt-5.5-codex"), true, true],
    [model("openai", "gpt-5.5-pro"), true, true],
    [model("github-copilot", "any-model", ["/responses"]), true, true],
    // Chat completions answers, but rejects tools.
    [model("openai", "gpt-6.1-sol"), false, true],
    [model("openai", "gpt-5.6-terra"), false, true],
    // The OpenAI id rules do not apply to another provider's model.
    [model("azure", "gpt-5.5-codex"), false, false],
    [model("openai", "gpt-5.5"), false, false],
    [
      model("openai", "gpt-5.5", ["/chat/completions", "/responses"]),
      false,
      false,
    ],
  ])("%o", (described, lacksChat, requiresResponses) => {
    expect(modelLacksChatCompletions(described)).toBe(lacksChat);
    expect(modelRequiresResponsesApi(described)).toBe(requiresResponses);
  });
});

describe("lacksOpenAiChatCompletions", () => {
  test("matches the models OpenAI serves only over Responses", () => {
    expect(lacksOpenAiChatCompletions("gpt-5.5-pro")).toBe(true);
    expect(lacksOpenAiChatCompletions("o3-pro")).toBe(true);
    expect(lacksOpenAiChatCompletions("gpt-5.3-codex")).toBe(true);
    expect(lacksOpenAiChatCompletions("openai/gpt-5.1-codex-max")).toBe(true);
  });

  test("leaves out gpt-5.6 and gpt-6, which answer chat completions without tools", () => {
    expect(lacksOpenAiChatCompletions("gpt-5.6-terra")).toBe(false);
    expect(lacksOpenAiChatCompletions("gpt-6.1-terra")).toBe(false);
    expect(lacksOpenAiChatCompletions("gpt-6-astra")).toBe(false);
    expect(lacksOpenAiChatCompletions("gpt-4o")).toBe(false);
  });
});

describe("getAgentRuntimeModelCompatibility", () => {
  test("applies maintained runtime provider requirements before protocol constraints", () => {
    expect(
      getAgentRuntimeModelCompatibility({
        inferenceProtocol: "anthropic",
        runtimeCommand: ["archestra-claude-code"],
        provider: "openai",
        modelId: "gpt-4o",
      }),
    ).toMatchObject({
      compatible: false,
      message: expect.stringContaining(
        "Claude Code runtime requires an Anthropic",
      ),
    });
    expect(
      getAgentRuntimeModelCompatibility({
        inferenceProtocol: "anthropic",
        runtimeCommand: ["archestra-claude-code"],
        provider: "anthropic",
        modelId: "claude-sonnet",
      }),
    ).toEqual({ compatible: true });
    for (const runtimeCommand of [
      ["archestra-codex"],
      ["archestra-codex-runtime"],
    ] as const) {
      expect(
        getAgentRuntimeModelCompatibility({
          inferenceProtocol: "openai_responses",
          runtimeCommand,
          provider: "gemini",
          modelId: "gemini-2.5-pro",
        }),
      ).toMatchObject({
        compatible: false,
        message: expect.stringContaining("Codex runtime requires an OpenAI"),
      });
    }
    expect(isClaudeCodeRuntimeCommand("archestra-claude-code")).toBe(true);
    expect(isClaudeCodeRuntimeCommand("archestra-claude-code-runtime")).toBe(
      true,
    );
    expect(isClaudeCodeRuntimeCommand("archestra-codex")).toBe(false);
    expect(isCodexRuntimeCommand("archestra-codex")).toBe(true);
    expect(isCodexRuntimeCommand("archestra-codex-runtime")).toBe(true);
    expect(isCodexRuntimeCommand("archestra-kimi")).toBe(false);
    expect(isGrokRuntimeCommand("archestra-grok")).toBe(true);
    expect(isGrokRuntimeCommand("archestra-grok-runtime")).toBe(true);
    expect(isGrokRuntimeCommand("archestra-codex")).toBe(false);
    expect(isKimiRuntimeCommand("archestra-kimi")).toBe(true);
    expect(isKimiRuntimeCommand("archestra-kimi-runtime")).toBe(true);
    expect(isKimiRuntimeCommand("archestra-grok")).toBe(false);
    expect(isCopilotRuntimeCommand("archestra-copilot")).toBe(true);
    expect(isCopilotRuntimeCommand("archestra-copilot-runtime")).toBe(true);
    expect(isCopilotRuntimeCommand("archestra-codex")).toBe(false);
  });

  test("runs the maintained Kimi Code runtime on Kimi Code models only", () => {
    for (const runtimeCommand of [
      ["archestra-kimi"],
      ["archestra-kimi-runtime"],
    ] as const) {
      const runtime = {
        inferenceProtocol: "openai_chat" as const,
        runtimeCommand,
      };
      expect(
        getAgentRuntimeModelCompatibility({
          ...runtime,
          provider: "kimi-code",
          modelId: "k3.1-pro",
        }),
      ).toEqual({ compatible: true });
      // A Kimi API Platform key is the Moonshot (Kimi) provider, not Kimi Code.
      for (const provider of ["kimi", "gemini"] as const) {
        expect(
          getAgentRuntimeProviderCompatibility({ ...runtime, provider }),
        ).toMatchObject({
          compatible: false,
          message: expect.stringContaining(
            "Kimi Code runtime requires a Kimi Code model",
          ),
        });
      }
    }
  });

  test("allows only Claude Bedrock models for the maintained Claude Code runtime", () => {
    for (const runtimeCommand of [
      ["archestra-claude-code"],
      ["archestra-claude-code-runtime"],
    ] as const) {
      const runtime = {
        inferenceProtocol: "anthropic" as const,
        runtimeCommand,
        provider: "bedrock" as const,
      };

      // Key filtering has no selected model yet, so Bedrock remains available
      // until its model-specific eligibility is evaluated.
      expect(getAgentRuntimeProviderCompatibility(runtime)).toEqual({
        compatible: true,
      });
      for (const modelId of [
        "anthropic.claude-sonnet-4-6",
        "us.anthropic.claude-sonnet-4-6",
        "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-6",
      ]) {
        expect(
          getAgentRuntimeModelCompatibility({ ...runtime, modelId }),
        ).toEqual({ compatible: true });
      }
      for (const modelId of ["amazon.nova-pro-v1:0", "google.gemini-2.5-pro"]) {
        expect(
          getAgentRuntimeModelCompatibility({ ...runtime, modelId }),
        ).toMatchObject({
          compatible: false,
          message: expect.stringContaining("requires a Claude model"),
        });
      }
    }
  });

  test("leaves built-in and non-vendor maintained runtimes on protocol compatibility", () => {
    for (const { runtimeCommand, inferenceProtocol } of [
      { runtimeCommand: null, inferenceProtocol: "openai_responses" },
      {
        runtimeCommand: ["archestra-opencode"],
        inferenceProtocol: "openai_responses",
      },
      {
        runtimeCommand: ["archestra-hermes"],
        inferenceProtocol: "openai_chat",
      },
      {
        runtimeCommand: ["archestra-openclaw"],
        inferenceProtocol: "openai_chat",
      },
      {
        runtimeCommand: ["archestra-grok"],
        inferenceProtocol: "openai_chat",
      },
    ] as const) {
      expect(
        getAgentRuntimeModelCompatibility({
          inferenceProtocol,
          runtimeCommand,
          provider: "gemini",
          modelId: "gemini-2.5-pro",
        }),
      ).toEqual({ compatible: true });
    }
  });

  test("serves Chat Completions-only router providers on Chat Completions images only", () => {
    // The router refuses Kimi on /responses because its translation drops
    // the reasoning Kimi thinking models replay on tool-call turns, so the
    // picker and the launch preflight must refuse the same pairing.
    for (const provider of ["kimi", "kimi-code"] as const) {
      for (const runtimeCommand of [null, ["archestra-opencode"]] as const) {
        expect(
          getAgentRuntimeModelCompatibility({
            inferenceProtocol: "openai_responses",
            runtimeCommand,
            provider,
            modelId: "k3.1-pro",
          }),
        ).toMatchObject({
          compatible: false,
          message: expect.stringContaining("Chat Completions endpoint only"),
        });
      }
      for (const runtimeCommand of [
        null,
        ["archestra-hermes"],
        ["archestra-grok"],
      ] as const) {
        expect(
          getAgentRuntimeModelCompatibility({
            inferenceProtocol: "openai_chat",
            runtimeCommand,
            provider,
            modelId: "k3.1-pro",
          }),
        ).toEqual({ compatible: true });
      }
    }
  });

  test("matches Anthropic, router-provider, and endpoint constraints", () => {
    expect(
      getAgentRuntimeModelCompatibility({
        inferenceProtocol: "anthropic",
        provider: "gemini",
        modelId: "gemini-2.5-pro",
      }),
    ).toMatchObject({
      compatible: false,
      message: expect.stringContaining("Anthropic API"),
    });
    expect(
      getAgentRuntimeModelCompatibility({
        inferenceProtocol: "openai_responses",
        provider: "ollama-native",
        modelId: "local-model",
      }),
    ).toMatchObject({
      compatible: false,
      message: expect.stringContaining("model router"),
    });
    expect(
      getAgentRuntimeModelCompatibility({
        inferenceProtocol: "openai_chat",
        provider: "github-copilot",
        modelId: "copilot-responses-only",
        supportedEndpoints: ["/responses"],
      }),
    ).toMatchObject({
      compatible: false,
      message: expect.stringContaining("Responses API"),
    });
    expect(
      getAgentRuntimeModelCompatibility({
        inferenceProtocol: "openai_chat",
        provider: "anthropic",
        modelId: "claude-sonnet",
      }),
    ).toEqual({ compatible: true });
  });
});

describe("provider API key optional helpers", () => {
  test("treats self-hosted providers as optional", () => {
    expect(isProviderApiKeyOptional({ provider: "ollama" })).toBe(true);
    expect(isProviderApiKeyOptional({ provider: "ollama-native" })).toBe(true);
    expect(isProviderApiKeyOptional({ provider: "vllm" })).toBe(true);
  });

  test("treats Azure as optional only when Entra ID is enabled", () => {
    expect(isProviderApiKeyOptional({ provider: "azure" })).toBe(false);
    expect(
      isProviderApiKeyOptional({
        provider: "azure",
        azureEntraIdEnabled: false,
      }),
    ).toBe(false);
    expect(
      isProviderApiKeyOptional({
        provider: "azure",
        azureEntraIdEnabled: true,
      }),
    ).toBe(true);
  });

  test("treats Anthropic as optional when keyless authentication is enabled", () => {
    expect(isProviderApiKeyOptional({ provider: "anthropic" })).toBe(false);
    expect(
      isProviderApiKeyOptional({
        provider: "anthropic",
        anthropicKeylessAuthEnabled: true,
      }),
    ).toBe(true);
  });

  test("lists providers with optional API keys", () => {
    expect(getProvidersWithOptionalApiKey()).toEqual([
      "ollama",
      "ollama-native",
      "vllm",
    ]);
    expect(
      getProvidersWithOptionalApiKey({ azureEntraIdEnabled: true }),
    ).toEqual(["ollama", "ollama-native", "vllm", "azure"]);
    expect(
      getProvidersWithOptionalApiKey({ anthropicKeylessAuthEnabled: true }),
    ).toEqual(["ollama", "ollama-native", "vllm", "anthropic"]);
  });
});

describe("isSelfHostedProvider", () => {
  test("matches only the self-hosted providers", () => {
    expect(isSelfHostedProvider("ollama")).toBe(true);
    // Both Ollama transports are the same self-hosted server, so the
    // Docker-localhost hint has to apply to each. Coverage is transitive
    // through the shared set today; assert it directly so a future split
    // cannot silently drop one.
    expect(isSelfHostedProvider("ollama-native")).toBe(true);
    expect(isSelfHostedProvider("vllm")).toBe(true);
  });

  test("excludes cloud keyless providers (no per-provider denylist needed)", () => {
    // These are optional-key via runtime flags but are NOT self-hosted, so the
    // Docker-localhost hint must not apply to them.
    expect(isSelfHostedProvider("azure")).toBe(false);
    expect(isSelfHostedProvider("anthropic")).toBe(false);
    expect(isSelfHostedProvider("openai")).toBe(false);
  });
});

describe("stripClaudeContextVariantSuffix", () => {
  test("drops a context-variant marker from a Claude id", () => {
    // The marker names the same model: every Claude with a 1M window has it by
    // default, at standard pricing.
    expect(stripClaudeContextVariantSuffix("claude-opus-4-8[1m]")).toBe(
      "claude-opus-4-8",
    );
    expect(stripClaudeContextVariantSuffix("claude-sonnet-4-5[200k]")).toBe(
      "claude-sonnet-4-5",
    );
  });

  test("drops it from a reseller's Claude id too", () => {
    expect(
      stripClaudeContextVariantSuffix(
        "us.anthropic.claude-sonnet-4-5-20250929-v1:0[1m]",
      ),
    ).toBe("us.anthropic.claude-sonnet-4-5-20250929-v1:0");
  });

  test("leaves an unmarked id untouched", () => {
    expect(stripClaudeContextVariantSuffix("claude-opus-4-8")).toBe(
      "claude-opus-4-8",
    );
  });

  test("leaves a bracketed segment that is not a token count", () => {
    // Only a token-count marker is understood; anything else keeps its meaning.
    expect(stripClaudeContextVariantSuffix("claude-opus-4-8[beta]")).toBe(
      "claude-opus-4-8[beta]",
    );
  });

  test("leaves non-Claude ids alone", () => {
    expect(stripClaudeContextVariantSuffix("gpt-5.4[1m]")).toBe("gpt-5.4[1m]");
    expect(stripClaudeContextVariantSuffix("llama3-2-90b[1m]")).toBe(
      "llama3-2-90b[1m]",
    );
  });

  test("only strips a marker at the end of the id", () => {
    expect(stripClaudeContextVariantSuffix("claude-[1m]-opus")).toBe(
      "claude-[1m]-opus",
    );
  });
});

describe("resolveClaudeContextVariant", () => {
  test("selects the explicit 1M variant for a Claude model with a 1M window", () => {
    expect(
      resolveClaudeContextVariant({
        modelId: "claude-opus-4-8",
        contextLength: 1_000_000,
      }),
    ).toBe("claude-opus-4-8[1m]");
  });

  test("leaves smaller, unknown, non-Claude, and already-marked models unchanged", () => {
    expect(
      resolveClaudeContextVariant({
        modelId: "claude-haiku-4-5",
        contextLength: 200_000,
      }),
    ).toBe("claude-haiku-4-5");
    expect(
      resolveClaudeContextVariant({
        modelId: "claude-uncatalogued",
        contextLength: null,
      }),
    ).toBe("claude-uncatalogued");
    expect(
      resolveClaudeContextVariant({
        modelId: "gpt-5.4",
        contextLength: 1_000_000,
      }),
    ).toBe("gpt-5.4");
    expect(
      resolveClaudeContextVariant({
        modelId: "claude-opus-4-8[1m]",
        contextLength: 1_000_000,
      }),
    ).toBe("claude-opus-4-8[1m]");
  });
});

describe("findTierDefault", () => {
  test("picks Kimi K3.1 Pro from Moonshot's catalog, not its Highspeed variant", () => {
    // The default matches as a substring, so `kimi-k3.1-pro-highspeed` matches
    // too; the plain model must still win.
    const models = [
      "kimi-k3.1-pro-highspeed",
      "kimi-k3",
      "kimi-k3.1-pro",
      "kimi-k2.6",
    ].map((modelId) => ({ modelId }));

    expect(findTierDefault(models, "kimi", "normal")?.modelId).toBe(
      "kimi-k3.1-pro",
    );
  });
});

describe("isSmallModel", () => {
  test("makes no claim when the serving backend reported no size", () => {
    // Only Ollama reports a parameter count today; everywhere else this is null
    // and the model must go unmarked rather than be assumed large or small.
    expect(isSmallModel(null)).toBe(false);
  });

  test("includes a model sitting exactly on the threshold", () => {
    expect(isSmallModel(SMALL_MODEL_MAX_PARAMETERS)).toBe(true);
  });

  test("marks models below the threshold and spares those above it", () => {
    expect(isSmallModel(1_000_000_000)).toBe(true);
    expect(isSmallModel(3_212_749_888)).toBe(true);
    expect(isSmallModel(8_030_261_248)).toBe(false);
    expect(isSmallModel(70_000_000_000)).toBe(false);
  });
});

describe("providerSearchTerms", () => {
  // The `vllm` entry is the generic OpenAI-compatible path, so an operator
  // searches it by the server they run, not by the engine it is named after.
  test.each([
    "llama.cpp",
    "LM Studio",
    "SGLang",
    "TGI",
    "LocalAI",
    // The old label, so nobody who already knows this entry as vLLM loses it.
    "vLLM",
  ])("makes the OpenAI-compatible entry reachable by %s", (term) => {
    expect(providerSearchTerms("vllm").toLowerCase()).toContain(
      term.toLowerCase(),
    );
  });

  test("is empty for providers whose own name is the only way to search them", () => {
    expect(providerSearchTerms("anthropic")).toBe("");
    expect(providerSearchTerms("openai")).toBe("");
  });

  test("labels the vLLM entry for the path it serves, not the one engine", () => {
    expect(providerDisplayNames.vllm).toBe("OpenAI-compatible");
  });
});

describe("getAgentRuntimeAllowedProtocols", () => {
  test("uses the maintained entrypoint even with arguments, and leaves custom commands unrestricted", () => {
    expect(
      getAgentRuntimeAllowedProtocols(["archestra-claude-code", "--verbose"]),
    ).toEqual(["anthropic"]);
    for (const command of [
      ["archestra-codex"],
      ["archestra-codex-runtime"],
    ] as const) {
      expect(getAgentRuntimeAllowedProtocols(command)).toEqual([
        "openai_responses",
        "openai_chat",
      ]);
    }
    for (const command of [
      ["archestra-grok"],
      ["archestra-grok-runtime"],
      ["archestra-kimi"],
      ["archestra-kimi-runtime"],
      ["archestra-copilot"],
      ["archestra-copilot-runtime"],
    ] as const) {
      expect(getAgentRuntimeAllowedProtocols(command)).toEqual(["openai_chat"]);
    }
    for (const command of [
      null,
      [],
      ["custom", "archestra-claude-code"],
      ["archestra-opencode"],
    ]) {
      expect(getAgentRuntimeAllowedProtocols(command)).toEqual([
        "openai_responses",
        "openai_chat",
        "anthropic",
      ]);
    }
  });

  test("rejects every disallowed Claude Code protocol at the shared compatibility boundary", () => {
    for (const inferenceProtocol of [
      "openai_responses",
      "openai_chat",
    ] as const) {
      expect(
        getAgentRuntimeProviderCompatibility({
          runtimeCommand: ["archestra-claude-code"],
          inferenceProtocol,
          provider: "anthropic",
        }),
      ).toMatchObject({
        compatible: false,
        message: expect.stringContaining("requires the Anthropic API"),
      });
    }
  });
});

describe("isClaudeOnBedrock", () => {
  test("reads Claude from plain ids, cross-region profiles and their ARNs", () => {
    expect(isClaudeOnBedrock("anthropic.claude-haiku-4-5-20251001-v1:0")).toBe(
      true,
    );
    expect(isClaudeOnBedrock("global.anthropic.claude-opus-4-8")).toBe(true);
    expect(
      isClaudeOnBedrock(
        "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      ),
    ).toBe(true);
    expect(isClaudeOnBedrock("us.zai.glm-5")).toBe(false);
  });
});

describe("isClaudeOnGithubCopilot", () => {
  test("reads Claude from Copilot's bare ids only", () => {
    expect(isClaudeOnGithubCopilot("claude-sonnet-4.5")).toBe(true);
    expect(isClaudeOnGithubCopilot("claude-opus-4.6")).toBe(true);
    expect(isClaudeOnGithubCopilot("gpt-4.1")).toBe(false);
    expect(isClaudeOnGithubCopilot("gemini-2.5-pro")).toBe(false);
    expect(isClaudeOnGithubCopilot("us.anthropic.claude-haiku-4-5")).toBe(
      false,
    );
  });
});

describe("Claude subscription runtimes", () => {
  test("offers the subscription to Claude Code and to custom images that declare it", () => {
    expect(
      runtimeSupportsClaudeSubscription({ command: ["archestra-claude-code"] }),
    ).toBe(true);
    expect(
      runtimeSupportsClaudeSubscription({
        command: ["custom-agent"],
        claudeCode: { authentication: "provider" },
      }),
    ).toBe(true);
    expect(
      runtimeSupportsClaudeSubscription({ command: ["custom-agent"] }),
    ).toBe(false);
    expect(
      runtimeSupportsClaudeSubscription({
        command: ["archestra-codex"],
        claudeCode: { authentication: "subscription" },
      }),
    ).toBe(false);
  });

  test("defaults Claude Code to the subscription and custom images to provider billing", () => {
    expect(
      runtimeRequestsClaudeSubscription({ command: ["archestra-claude-code"] }),
    ).toBe(true);
    expect(
      runtimeRequestsClaudeSubscription({
        command: ["archestra-claude-code"],
        claudeCode: { authentication: "provider" },
      }),
    ).toBe(false);
    expect(runtimeRequestsClaudeSubscription({ command: null })).toBe(false);
    expect(
      runtimeRequestsClaudeSubscription({
        command: null,
        claudeCode: { authentication: "subscription" },
      }),
    ).toBe(true);
  });

  test("a custom subscription image follows any organization default model", () => {
    expect(
      getAgentRuntimeDefaultModelCompatibility({
        inferenceProtocol: "anthropic",
        runtimeCommand: ["custom-agent"],
        provider: "openai",
        modelId: "gpt-5",
        claudeCodeAuthentication: "subscription",
      }),
    ).toEqual({ compatible: true });
    expect(
      getAgentRuntimeDefaultModelCompatibility({
        inferenceProtocol: "anthropic",
        runtimeCommand: ["custom-agent"],
        provider: "openai",
        modelId: "gpt-5",
      }).compatible,
    ).toBe(false);
  });
});

describe("getAgentRuntimeDefaultModelFit", () => {
  const fits = (
    command: string,
    provider: "anthropic" | "xai" | "openai" | "kimi-code",
    modelId: string,
  ) =>
    getAgentRuntimeDefaultModelFit({
      inferenceProtocol: "openai_chat",
      runtimeCommand: [command],
      provider,
      modelId,
    }).compatible;

  test("a runtime built for one provider family runs a default of that family only", () => {
    expect(fits("archestra-grok", "xai", "grok-4.3")).toBe(true);
    expect(fits("archestra-grok-runtime", "xai", "grok-4.3")).toBe(true);
    expect(fits("archestra-grok", "anthropic", "claude-sonnet-4-5")).toBe(
      false,
    );
    expect(fits("archestra-grok", "openai", "gpt-4.1")).toBe(false);
    expect(fits("archestra-kimi", "kimi-code", "k3.1-pro")).toBe(true);
    expect(fits("archestra-kimi", "xai", "grok-4.3")).toBe(false);
    expect(fits("archestra-codex", "openai", "gpt-4.1")).toBe(true);
  });

  test("a provider-neutral harness fits any default it can run", () => {
    for (const command of [
      "archestra-hermes",
      "archestra-openclaw",
      "archestra-copilot",
      "custom-agent",
    ]) {
      expect(fits(command, "anthropic", "claude-sonnet-4-5")).toBe(true);
      expect(fits(command, "xai", "grok-4.3")).toBe(true);
    }
  });

  test("an unfit default is no incompatibility: choosing it as the default stays allowed", () => {
    // The rule that guards changing the organization's default does not
    // narrow with the fit rule, so a Grok Build agent that follows the
    // default never blocks a Claude default.
    expect(
      getAgentRuntimeDefaultModelCompatibility({
        inferenceProtocol: "openai_chat",
        runtimeCommand: ["archestra-grok"],
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
      }),
    ).toEqual({ compatible: true });
  });
});

describe("withClaudeAccountItRuns", () => {
  const custom = {
    command: ["custom-claude-entrypoint"],
    claudeCode: { authentication: "subscription" as const, model: "opus" },
  };
  const maintained = { ...custom, command: ["archestra-claude-code"] };

  test("an agent saved before people could choose ran a custom image on its provider connection, whatever it stored", () => {
    expect(
      withClaudeAccountItRuns({ runtime: custom, savedBeforeChoosing: true }),
    ).toEqual({
      ...custom,
      claudeCode: { authentication: "provider", model: "opus" },
    });
  });

  test("the maintained runtime, and an agent saved with its accounts, run what they store", () => {
    expect(
      withClaudeAccountItRuns({
        runtime: maintained,
        savedBeforeChoosing: true,
      }),
    ).toBe(maintained);
    expect(
      withClaudeAccountItRuns({ runtime: custom, savedBeforeChoosing: false }),
    ).toBe(custom);
  });
});

describe("startingClaudeAuthentication", () => {
  const custom = {
    command: ["custom-claude-entrypoint"],
    claudeCode: { authentication: "subscription" as const },
  };

  test("a custom image's stored subscription starts nobody on one without a rule", () => {
    expect(
      startingClaudeAuthentication({ runtime: custom, ruleKind: null }),
    ).toBe("provider");
  });

  test("the maintained runtime starts new agents on what it stores, and a rule's kind wins everywhere", () => {
    expect(
      startingClaudeAuthentication({
        runtime: { ...custom, command: ["archestra-claude-code"] },
        ruleKind: null,
      }),
    ).toBe("subscription");
    expect(
      startingClaudeAuthentication({
        runtime: custom,
        ruleKind: "subscription",
      }),
    ).toBe("subscription");
    expect(
      startingClaudeAuthentication({
        runtime: { ...custom, claudeCode: { authentication: "subscription" } },
        ruleKind: "key",
      }),
    ).toBe("provider");
  });
});
