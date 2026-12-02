// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { ModelCapabilities } from "@/lib/llm-models.query";
import {
  embeddingDimensionsLabel,
  embeddingOptionCapabilities,
} from "./embedding-model-option";

describe("embeddingDimensionsLabel", () => {
  it("tells a model stored below its native size apart from one stored at it", () => {
    expect(
      embeddingDimensionsLabel({
        provider: "openai",
        modelId: "text-embedding-3-large",
        dimensions: 1536,
      }),
    ).toBe("1536 of 3072 dims");
    expect(
      embeddingDimensionsLabel({
        provider: "openai",
        modelId: "text-embedding-3-small",
        dimensions: 1536,
      }),
    ).toBe("1536 dims");
    // Raised to the native size in the model editor: nothing is shortened.
    expect(
      embeddingDimensionsLabel({
        provider: "openai",
        modelId: "text-embedding-3-large",
        dimensions: 3072,
      }),
    ).toBe("3072 dims");
  });

  it("names a native size only for the models model sync knows it for", () => {
    expect(
      embeddingDimensionsLabel({
        provider: "gemini",
        modelId: "gemini-embedding-001",
        dimensions: 768,
      }),
    ).toBe("768 of 3072 dims");
    // An id that merely starts like a known one is not that model.
    expect(
      embeddingDimensionsLabel({
        provider: "gemini",
        modelId: "gemini-embedding-next",
        dimensions: 768,
      }),
    ).toBe("768 dims");
  });

  it("has no label for a model without configured dimensions", () => {
    expect(
      embeddingDimensionsLabel({
        provider: "vllm",
        modelId: "custom-embedder",
        dimensions: null,
      }),
    ).toBeUndefined();
  });
});

describe("embeddingOptionCapabilities", () => {
  it("keeps what an embedding model reads and drops the chat-only facts", () => {
    const capabilities: ModelCapabilities = {
      contextLength: 8191,
      inputModalities: null,
      outputModalities: null,
      supportsToolCalling: false,
      supportsReasoningEffort: null,
      outputLength: null,
      supportedReasoningEfforts: null,
      recommendedForAgents: false,
      pricePerMillionInput: null,
      pricePerMillionOutput: null,
      pricePerMillionCacheRead: null,
      pricePerMillionCacheWrite: null,
      isCustomPrice: false,
      priceSource: "default",
      cachePriceSource: "default",
      mediaPricing: null,
    };

    expect(embeddingOptionCapabilities(capabilities)).toMatchObject({
      contextLength: 8191,
      inputModalities: ["text"],
      supportsToolCalling: null,
      recommendedForAgents: null,
    });
  });
});
