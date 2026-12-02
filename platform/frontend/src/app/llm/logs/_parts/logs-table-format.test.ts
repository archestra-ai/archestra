// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  describeModelOrigin,
  formatRequestCost,
  formatUsageCost,
  sessionTitleOf,
  shortModelName,
} from "./logs-table-format";

describe("shortModelName", () => {
  it.each([
    ["claude-opus-4-1-20250805", "Opus 4.1"],
    ["claude-sonnet-4-20250514", "Sonnet 4"],
    ["claude-3-5-sonnet-20241022", "Sonnet 3.5"],
    ["anthropic/claude-opus-4.8", "Opus 4.8"],
    // Bedrock: region + vendor prefix, version suffix, then a date.
    ["us.anthropic.claude-sonnet-4-20250514-v1:0", "Sonnet 4"],
    ["gpt-5.4-mini", "GPT-5.4 mini"],
    ["gpt-4o-2024-08-06", "GPT-4o"],
    ["text-embedding-3-small", "Embedding 3 small"],
    ["gemini-2.5-pro", "Gemini 2.5 Pro"],
    ["meta-llama/llama-3.3-70b-instruct:free", "Llama 3.3 70B"],
    // An Ollama size tag is part of the name, unlike `:free`.
    ["qwen2.5:7b", "Qwen2.5 7B"],
    ["mistral-large-latest", "Mistral large"],
  ])("%s → %s", (model, expected) => {
    expect(shortModelName(model)).toBe(expected);
  });
});

describe("describeModelOrigin", () => {
  it("names the maker from the model id, whichever provider served it", () => {
    expect(
      describeModelOrigin({
        model: "us.anthropic.claude-sonnet-4-20250514-v1:0",
        interactionType: "bedrock:converse",
      }),
    ).toEqual({ kind: "maker", provider: "anthropic", name: "Anthropic" });
    expect(
      describeModelOrigin({
        model: "gemini-2.5-pro",
        interactionType: null,
      }),
    ).toEqual({ kind: "maker", provider: "gemini", name: "Google" });
  });

  it("credits Moonshot with Kimi Code plan models", () => {
    expect(
      describeModelOrigin({
        model: "k3.1-pro",
        interactionType: "kimi-code:chatCompletions",
      }),
    ).toEqual({ kind: "maker", provider: "kimi", name: "Moonshot" });
    expect(
      describeModelOrigin({
        model: "kimi-for-coding",
        interactionType: "kimi-code:chatCompletions",
      }),
    ).toEqual({ kind: "maker", provider: "kimi", name: "Moonshot" });
    // Only plan ids are Moonshot's.
    expect(
      describeModelOrigin({
        model: "llama3.1",
        interactionType: "kimi-code:chatCompletions",
      }),
    ).toEqual({ kind: "unknown", name: "Meta" });
    // Another vendor's k-numbered model is not Moonshot's.
    expect(
      describeModelOrigin({
        model: "k2-think",
        interactionType: "ollama:chatCompletions",
      }),
    ).toEqual({ kind: "aggregator", provider: "ollama" });
  });

  it("does not credit a first-party provider with a model it did not make", () => {
    // OpenAI's endpoint serving an unknown id is not evidence OpenAI made it.
    expect(
      describeModelOrigin({
        model: "llama-3.3-70b-instruct",
        interactionType: "openai:chatCompletions",
      }),
    ).toEqual({ kind: "unknown", name: "Meta" });
  });

  it("credits a first-party provider with an id no vendor pattern knows", () => {
    // OpenAI serves only its own models, so an unfamiliar id on its endpoint
    // (a moderation or speech model) is still OpenAI's.
    expect(
      describeModelOrigin({
        model: "omni-moderation-latest",
        interactionType: "openai:passthrough",
      }),
    ).toEqual({ kind: "maker", provider: "openai", name: "OpenAI" });
    expect(
      describeModelOrigin({
        model: "omni-moderation-latest",
        interactionType: null,
      }),
    ).toEqual({ kind: "unknown", name: "Self-hosted" });
  });

  it.each([
    ["qwen/qwen3-coder", "Qwen"],
    ["acme-labs/widget-1", "Acme"],
    ["my-finetune", "Self-hosted"],
  ])("guesses a vendor for %s instead of 'Unknown provider'", (model, name) => {
    expect(describeModelOrigin({ model, interactionType: null })).toEqual({
      kind: "unknown",
      name,
    });
  });
});

describe("formatUsageCost", () => {
  it.each([
    [0, "$0"],
    // Sub-cent spend must not read as free.
    [0.00004, "<$0.01"],
    [0.01, "$0.01"],
    [12.345, "$12.35"],
    [1234, "$1.2K"],
  ])("%s → %s", (value, expected) => {
    expect(formatUsageCost(value)).toBe(expected);
  });
});

describe("formatRequestCost", () => {
  it("keeps sub-cent requests distinguishable instead of all reading <$0.01", () => {
    expect(formatRequestCost(0.00501)).toBe("$0.005");
    expect(formatRequestCost(0.0012)).toBe("$0.0012");
    expect(formatRequestCost(0.0612)).toBe("$0.061");
  });

  it("floors dust and reads zero as zero", () => {
    expect(formatRequestCost(0.00002)).toBe("<$0.0001");
    expect(formatRequestCost(0)).toBe("$0");
  });
});

describe("sessionTitleOf", () => {
  it("prefers a generated title over the message preview", () => {
    expect(
      sessionTitleOf({
        claudeCodeTitle: "Fix checkout latency",
        lastUserMessagePreview: "hello",
      }),
    ).toBe("Fix checkout latency");
  });

  it("strips coding-client harness markup from the preview", () => {
    expect(
      sessionTitleOf({
        lastUserMessagePreview:
          'The user sent a new message while you were working:\n<pasted_content id="eea9">\nReview of 30966b628: three low items\n</pasted_content>',
      }),
    ).toBe("Review of 30966b628: three low items");
    expect(
      sessionTitleOf({
        lastUserMessagePreview:
          "<system-reminder>\nContents of AGENTS.md …\n</system-reminder>\nWhy is CI red?",
      }),
    ).toBe("Why is CI red?");
  });

  it("returns null when the preview is only markup", () => {
    expect(
      sessionTitleOf({
        lastUserMessagePreview: "<system-reminder>\nContents of AGENTS.md …",
      }),
    ).toBeNull();
  });
});

describe("sessionTitleOf markdown", () => {
  it("drops Markdown and HTML-entity syntax from the preview", () => {
    expect(
      sessionTitleOf({
        lastUserMessagePreview:
          "> Four concurrent clients: **860 → 178 events/sec**, about `79%` lower.&#x20;Too high &amp; slow.",
      }),
    ).toBe(
      "Four concurrent clients: 860 → 178 events/sec, about 79% lower. Too high & slow.",
    );
  });
});
