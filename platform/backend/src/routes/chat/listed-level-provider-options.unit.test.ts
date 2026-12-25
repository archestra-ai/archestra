import { describe, expect, test } from "vitest";
import { buildListedLevelProviderOptions } from "./listed-level-provider-options";

const ALL = ["low", "medium", "high"] as const;

describe("buildListedLevelProviderOptions", () => {
  test.each(["openai", "anthropic", "openrouter", "vllm"])(
    "leaves %s turns alone",
    (provider) => {
      expect(
        buildListedLevelProviderOptions({
          provider,
          thinkingEffort: "high",
          supportedReasoningEfforts: ALL,
          usesResponsesApi: false,
        }),
      ).toBeUndefined();
    },
  );

  test.each(["azure", "github-copilot"])(
    "%s: no chosen depth sends nothing",
    (provider) => {
      expect(
        buildListedLevelProviderOptions({
          provider,
          thinkingEffort: null,
          supportedReasoningEfforts: ALL,
          usesResponsesApi: true,
        }),
      ).toBeUndefined();
    },
  );

  test.each([null, [], ["none", "xhigh"]])(
    "a model with no usable level in %j sends nothing",
    (supportedReasoningEfforts) => {
      expect(
        buildListedLevelProviderOptions({
          provider: "github-copilot",
          thinkingEffort: "low",
          supportedReasoningEfforts,
          usesResponsesApi: false,
        }),
      ).toBeUndefined();
    },
  );

  test("an Azure Responses deployment forces reasoning so an alias keeps its effort", () => {
    expect(
      buildListedLevelProviderOptions({
        provider: "azure",
        thinkingEffort: "high",
        supportedReasoningEfforts: ALL,
        usesResponsesApi: true,
      }),
    ).toEqual({
      openai: { reasoningEffort: "high", forceReasoning: true },
      openaiCompatible: { reasoningEffort: "high" },
    });
  });

  test("an Azure Chat Completions deployment gets the nearest accepted level", () => {
    // DeepSeek-V4.1-Flash on Foundry takes none|low|high|max and 400s on medium.
    expect(
      buildListedLevelProviderOptions({
        provider: "azure",
        thinkingEffort: "medium",
        supportedReasoningEfforts: ["none", "low", "high", "max"],
        usesResponsesApi: false,
      }),
    ).toEqual({
      openai: { reasoningEffort: "low" },
      openaiCompatible: { reasoningEffort: "low" },
    });
  });

  test("a Copilot chat model gets the effort without forcing the reasoning role", () => {
    // Forcing would switch the system prompt to `developer`, which Copilot's
    // Claude and Gemini models do not take.
    expect(
      buildListedLevelProviderOptions({
        provider: "github-copilot",
        thinkingEffort: "low",
        supportedReasoningEfforts: ALL,
        usesResponsesApi: false,
      }),
    ).toEqual({ openai: { reasoningEffort: "low" } });
  });

  test("a Copilot Responses model forces reasoning", () => {
    expect(
      buildListedLevelProviderOptions({
        provider: "github-copilot",
        thinkingEffort: "high",
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
        usesResponsesApi: true,
      }),
    ).toEqual({ openai: { reasoningEffort: "high", forceReasoning: true } });
  });
});
