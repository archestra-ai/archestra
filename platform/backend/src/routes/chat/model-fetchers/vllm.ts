import type {
  SupportedEmbeddingDimension,
  SupportedProvider,
} from "@archestra/shared";
import { makeBearerFetcher } from "./bearer-fetcher";
import type { FetchedModelCapabilities, ModelInfo } from "./types";

interface VllmRawModel {
  id: string;
  created?: number;
  /** Untyped at the boundary: this is whatever the server serialised. */
  max_model_len?: unknown;
  /**
   * Fireworks, reached through a vLLM-type key, says what each model is:
   * `EMBEDDING_MODEL` marks an embedding model. vLLM itself sends no such field.
   */
  kind?: unknown;
}

export const fetchVllmModels = makeBearerFetcher<VllmRawModel>({
  provider: "vllm",
  configKey: "vllm",
  errorLabel: "vLLM models",
  placeholderToken: true,
  mapModel: mapVllmModel,
});

/**
 * vLLM reports the context window the server was launched with, including any
 * `--max-model-len` override, so it is the only source that describes this
 * deployment rather than the model in general. Registry entries for one model
 * disagree by an order of magnitude precisely because each deployment sets its
 * own.
 *
 * Absent stays `undefined` rather than null so an older server that omits the
 * field falls through to the tiers below instead of pinning the column empty.
 */
function mapVllmModel(
  model: VllmRawModel,
  provider: SupportedProvider,
): ModelInfo {
  const contextLength = readPositiveInteger(model.max_model_len);
  const capabilities: FetchedModelCapabilities = {
    ...(contextLength === undefined ? {} : { contextLength }),
    ...(model.kind === "EMBEDDING_MODEL"
      ? {
          embeddingDimensions: fireworksEmbeddingDimensions(model.id),
          inputModalities: ["text"],
          outputModalities: [],
          supportsToolCalling: false,
        }
      : {}),
  };
  return {
    id: model.id,
    displayName: model.id,
    provider,
    createdAt: model.created
      ? new Date(model.created * 1000).toISOString()
      : undefined,
    ...(Object.keys(capabilities).length === 0 ? {} : { capabilities }),
  };
}

/**
 * The vector size to request from a Fireworks embedding model. Fireworks lists
 * no size, so this is a starting value an administrator can change on the
 * model. The fixed-size models carry their size in their names (bge-small 384;
 * bge-base, gte-base and nomic-embed-text 768). Every other Fireworks
 * embedding model either returns 1024 values or can be asked for 1024 through
 * the `dimensions` parameter (the Qwen3 Embedding models, whose full sizes of
 * 2560 and 4096 have no indexed column).
 */
function fireworksEmbeddingDimensions(
  modelId: string,
): SupportedEmbeddingDimension {
  const name = modelId.toLowerCase().split("/").pop() ?? "";
  if (name.includes("bge-small")) return 384;
  if (/bge-base|gte-base|nomic-embed-text/.test(name)) return 768;
  return 1024;
}

/**
 * The value lands in an integer column at the top of the capability priority
 * chain, where no later tier can correct it, and nothing between here and there
 * validates the response body. Anything that is not already a positive integer
 * is discarded rather than coerced.
 */
function readPositiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}
