import { describe, expect, test } from "vitest";
import { findVertexMultimodalEmbeddingModel } from "./vertex-models";

describe("findVertexMultimodalEmbeddingModel", () => {
  test("tolerates the Vertex resource-name and GenAI prefixes", () => {
    expect(
      findVertexMultimodalEmbeddingModel(
        "publishers/google/models/multimodalembedding@001",
      )?.modelId,
    ).toBe("multimodalembedding@001");
    expect(
      findVertexMultimodalEmbeddingModel("models/multimodalembedding@001")
        ?.modelId,
    ).toBe("multimodalembedding@001");
  });

  test("returns undefined for other models", () => {
    expect(
      findVertexMultimodalEmbeddingModel("gemini-embedding-2"),
    ).toBeUndefined();
    expect(
      findVertexMultimodalEmbeddingModel("text-embedding-005"),
    ).toBeUndefined();
  });
});
