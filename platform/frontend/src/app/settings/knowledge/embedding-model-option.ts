// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import { nativeEmbeddingDimensions } from "@archestra/shared";
import type { ModelCapabilities } from "@/lib/llm-models.query";

/**
 * What the embedding model picker shows about a model's size: the dimensions
 * its vectors are stored at and, when the model natively produces more, that
 * count too ("1536 of 3072 dims"). The stored size is a setting of the model
 * (Model Providers > Models), and some models start below their native size, so
 * the stored number alone makes a large model look like a small one.
 */
export function embeddingDimensionsLabel(params: {
  provider: string;
  modelId: string;
  dimensions: number | null | undefined;
}): string | undefined {
  const { dimensions } = params;
  if (!dimensions) return undefined;
  const native = nativeEmbeddingDimensions(params);
  return native && native > dimensions
    ? `${dimensions} of ${native} dims`
    : `${dimensions} dims`;
}

/**
 * The capabilities worth showing on an embedding model: what it reads and how
 * much input it takes. Tool calling, reasoning and "recommended for agents"
 * describe chat models and are left out, so the option row does not say
 * "Tool calling not supported" about a model that was never meant to call
 * tools. Every embedding model here reads text.
 */
export function embeddingOptionCapabilities(
  capabilities: ModelCapabilities | null | undefined,
): ModelCapabilities | undefined {
  if (!capabilities) return undefined;
  return {
    ...capabilities,
    inputModalities: capabilities.inputModalities ?? ["text"],
    supportsToolCalling: null,
    supportsReasoningEffort: null,
    recommendedForAgents: null,
  };
}
