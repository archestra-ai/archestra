import { DEFAULT_REASONING_EFFORT } from "@archestra/shared/statistics";
import { describe, expect, test } from "vitest";
import { extractReasoningEffort } from "./reasoning-effort";

describe("extractReasoningEffort", () => {
  test.each([
    [
      "openai:chatCompletions",
      { model: "m", messages: [], reasoning_effort: "high" },
      "high",
    ],
    [
      "openai:responses",
      { model: "m", input: "hi", reasoning: { effort: "xhigh" } },
      "xhigh",
    ],
    [
      "anthropic:messages",
      { model: "m", messages: [], output_config: { effort: "Max" } },
      "max",
    ],
    [
      "gemini:generateContent",
      {
        contents: [],
        generationConfig: { thinkingConfig: { thinkingLevel: "LOW" } },
      },
      "low",
    ],
    [
      "bedrock:converse",
      {
        messages: [],
        additionalModelRequestFields: {
          reasoningConfig: { maxReasoningEffort: "medium" },
        },
      },
      "medium",
    ],
  ] as const)("reads the %s setting", (providerType, request, expected) => {
    expect(extractReasoningEffort(providerType, request)).toBe(expected);
  });

  test("a generation request without a setting uses the model's default", () => {
    expect(
      extractReasoningEffort("openai:chatCompletions", {
        model: "m",
        messages: [],
      }),
    ).toBe(DEFAULT_REASONING_EFFORT);
    expect(
      extractReasoningEffort("openai:chatCompletions", {
        messages: [],
        reasoning_effort: "  ",
      }),
    ).toBe(DEFAULT_REASONING_EFFORT);
  });

  test("a call that is not a generation request records nothing", () => {
    expect(
      extractReasoningEffort("openai:embeddings", {
        model: "m",
        input: "hi",
        reasoning_effort: "high",
      }),
    ).toBeNull();
    expect(extractReasoningEffort("azure:images", { prompt: "x" })).toBeNull();
    expect(
      extractReasoningEffort("openai:chatCompletions", undefined),
    ).toBeNull();
  });
});
