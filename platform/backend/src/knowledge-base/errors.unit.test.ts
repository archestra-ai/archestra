import { describe, expect, test } from "vitest";
import {
  EmbeddingProviderUnreachableError,
  normalizeEmbeddingError,
  toKnowledgeBaseUserMessage,
  UnsupportedEmbeddingProviderError,
  UnusableEmbeddingResponseError,
} from "./errors";

describe("toKnowledgeBaseUserMessage", () => {
  test("returns the actionable message for a KB error", () => {
    const err = new UnsupportedEmbeddingProviderError("anthropic", "claude");
    expect(toKnowledgeBaseUserMessage(err)).toBe(err.userMessage);
  });

  test("returns undefined for a non-KB error (falls back to generic)", () => {
    expect(toKnowledgeBaseUserMessage(new Error("boom"))).toBeUndefined();
    expect(toKnowledgeBaseUserMessage("boom")).toBeUndefined();
  });
});

describe("normalizeEmbeddingError", () => {
  test("wraps a raw error as EmbeddingProviderUnreachableError with context", () => {
    const result = normalizeEmbeddingError(new Error("ECONNREFUSED"), {
      provider: "bedrock",
      model: "amazon.titan-embed-text-v2:0",
    });
    expect(result).toBeInstanceOf(EmbeddingProviderUnreachableError);
    expect(result.userMessage).toContain("bedrock");
    expect(result.userMessage).toContain("amazon.titan-embed-text-v2:0");
  });

  test("passes an already-typed KB error through unchanged", () => {
    const original = new UnusableEmbeddingResponseError(
      "openai",
      "text-embedding-3-small",
      "empty vector",
    );
    expect(
      normalizeEmbeddingError(original, { provider: "openai", model: "x" }),
    ).toBe(original);
  });
});
