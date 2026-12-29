import type {
  SupportedProvider,
  SupportedProviderDiscriminator,
} from "@archestra/shared";
import { openRouterAttributionHeaders } from "@/clients/openrouter-attribution";
import { getOpenRouterReportedCost } from "@/clients/openrouter-reported-cost";
import type { AzureIdentity, VertexAiSettings } from "@/types";
import { callAzureEmbedding } from "./azure";
import { callBedrockEmbedding } from "./bedrock";
import { callCohereEmbedding } from "./cohere";
import { callGeminiEmbedding } from "./gemini";
import { callOpenAIEmbedding, OpenAIEmbeddingError } from "./openai";
import type {
  EmbeddingApiResponse,
  EmbeddingInput,
  EmbeddingPurpose,
} from "./types";
import { callVoyageEmbedding } from "./voyage";

type EmbeddingCall = (params: {
  inputs: EmbeddingInput[];
  model: string;
  apiKey: string | null;
  baseUrl?: string | null;
  /** Azure AI Foundry only: the identity a keyless connection signs in as. */
  azureIdentity?: AzureIdentity | null;
  /** Gemini on Vertex AI only: the connection's own project, location and identity. */
  vertexAiSettings?: VertexAiSettings | null;
  dimensions?: number;
  /** Forwarded to clients that condition the vector on it (Bedrock/Cohere). */
  purpose?: EmbeddingPurpose;
}) => Promise<EmbeddingApiResponse>;

interface EmbeddingAdapter {
  call: EmbeddingCall;
  discriminator: SupportedProviderDiscriminator;
}

/**
 * Keyless configs (Ollama, Azure Entra ID, Vertex AI) historically resolved to
 * the literal placeholder "unused", which every client except Bedrock treats as
 * "no key". Only Bedrock must distinguish a genuinely-absent key (→ IAM/IRSA
 * auth), so it alone receives `null`; all other clients keep their `string` key
 * contract via this placeholder.
 */
const KEYLESS_PLACEHOLDER = "unused";

// `const` is not hoisted, so the shared adapters are declared before the
// registry that references them.
const OPENAI_WIRE: EmbeddingAdapter = {
  call: withPlaceholderKey(callOpenAIEmbedding),
  discriminator: "openai:embeddings",
};

// Ollama/Mistral serve a fixed native dimension and reject the OpenAI
// `dimensions` truncation parameter, so drop it before the call.
const OPENAI_WIRE_FIXED_DIMENSION: EmbeddingAdapter = {
  call: withPlaceholderKey(callOpenAIEmbedding, { dropDimensions: true }),
  discriminator: "openai:embeddings",
};

// Servers behind a vLLM-type key differ: vLLM honors `dimensions` for
// Matryoshka models and rejects it for the rest; Fireworks honors it for its
// resizable models and rejects it for the rest. So it is sent, and a request
// the server rejects is retried once without it. The dispatcher then checks
// the returned length, so a model that cannot return the configured size
// fails with that size in the error rather than storing a wrong vector.
const OPENAI_WIRE_OPTIONAL_DIMENSIONS: EmbeddingAdapter = {
  call: withPlaceholderKey(callOpenAIEmbeddingWithDimensionsFallback),
  discriminator: "openai:embeddings",
};

const OPENROUTER_WIRE: EmbeddingAdapter = {
  call: (params) =>
    callOpenAIEmbedding({
      ...params,
      apiKey: params.apiKey ?? KEYLESS_PLACEHOLDER,
      headers: openRouterAttributionHeaders(),
      readReportedCost: getOpenRouterReportedCost,
    }),
  discriminator: "openai:embeddings",
};

/**
 * Which embedding client (if any) each provider uses.
 *
 * A `null` entry means the provider genuinely has no embedding path and must be
 * rejected — never silently sent to the OpenAI-compatible client (spec item 2).
 * The allowlist is verified against provider documentation and this repo's own
 * proxy embedding routes, not assumed:
 *   - native: gemini (own SDK), azure (Azure OpenAI), bedrock (Amazon Titan,
 *     Cohere on Bedrock), cohere (Embed v3/v4 over /v2/embed);
 *   - OpenAI-compatible /v1/embeddings: openai, openrouter, zhipuai, ollama,
 *     mistral, vllm (also Fireworks and other hosted servers);
 *   - everything else → null.
 *
 * The registry encodes adapter behavior (which client, which discriminator,
 * whether the `dimensions` parameter is honored), not a mere yes/no. It is an
 * exhaustive `Record`, so adding a new `SupportedProvider` is a compile error
 * here until its embedding support is decided.
 */
export const EMBEDDING_ADAPTERS: Record<
  SupportedProvider,
  EmbeddingAdapter | null
> = {
  // Native embedding clients.
  gemini: {
    call: withPlaceholderKey(callGeminiEmbedding),
    discriminator: "gemini:embeddings",
  },
  azure: {
    call: withPlaceholderKey(callAzureEmbedding),
    discriminator: "openai:embeddings",
  },
  // Bedrock is the only client that accepts a nullable key: `null` selects
  // IAM/IRSA auth rather than a bearer placeholder.
  bedrock: { call: callBedrockEmbedding, discriminator: "bedrock:embeddings" },
  cohere: {
    call: withPlaceholderKey(callCohereEmbedding),
    discriminator: "cohere:embeddings",
  },
  // Embeddings-only provider: it has no chat path to be the "rest" of, so this
  // adapter is the entire reason `voyage` is a SupportedProvider at all.
  voyage: {
    call: withPlaceholderKey(callVoyageEmbedding),
    discriminator: "voyage:embeddings",
  },

  // OpenAI-compatible, honor the `dimensions` parameter.
  openai: OPENAI_WIRE,
  openrouter: OPENROUTER_WIRE,
  zhipuai: OPENAI_WIRE,

  // OpenAI-compatible, fixed native dimension — drop `dimensions`.
  ollama: OPENAI_WIRE_FIXED_DIMENSION,
  mistral: OPENAI_WIRE_FIXED_DIMENSION,

  // OpenAI-compatible, `dimensions` honored by some models only.
  vllm: OPENAI_WIRE_OPTIONAL_DIMENSIONS,

  // No embedding support — reject (they error/crash on the OpenAI path today).
  // The native Ollama provider is chat-only (`/api/chat`); Ollama embeddings go
  // through the OpenAI-compatible `ollama` provider above, so reject here.
  "ollama-native": null,
  anthropic: null,
  jev: null,
  cerebras: null,
  deepseek: null,
  groq: null,
  perplexity: null,
  xai: null,
  minimax: null,
  kimi: null,
  "kimi-code": null,
  "github-copilot": null,
  "microsoft-365-copilot": null,
  // Chat-only integration; embeddings are not wired for the Archestra provider.
  archestra: null,
};

// ===== Internal helpers =====

/**
 * Adapt a client that requires a key string into an `EmbeddingCall` (nullable
 * key), substituting the keyless placeholder — and optionally dropping the
 * `dimensions` parameter for providers that reject it.
 */
function withPlaceholderKey(
  call: (params: {
    inputs: EmbeddingInput[];
    model: string;
    apiKey: string;
    baseUrl?: string | null;
    dimensions?: number;
  }) => Promise<EmbeddingApiResponse>,
  opts?: { dropDimensions?: boolean },
): EmbeddingCall {
  return (params) =>
    call({
      ...params,
      apiKey: params.apiKey ?? KEYLESS_PLACEHOLDER,
      ...(opts?.dropDimensions ? { dimensions: undefined } : {}),
    });
}

/**
 * Endpoint/model pairs that rejected the `dimensions` parameter, so later
 * batches skip the failing first attempt. Per process and bounded: a server
 * that gains support is picked up again after a restart.
 */
const REJECTS_DIMENSIONS = new Set<string>();
const REJECTS_DIMENSIONS_MAX_ENTRIES = 1_000;

/**
 * `callOpenAIEmbedding` that sends `dimensions` and, when the server rejects
 * the request as invalid, retries once without it. The first error is the one
 * surfaced when the retry fails too (the parameter was not the problem) or
 * returns vectors of another size (the model cannot return the configured
 * size, and the server's own words say why).
 */
async function callOpenAIEmbeddingWithDimensionsFallback(
  params: Parameters<typeof callOpenAIEmbedding>[0],
): Promise<EmbeddingApiResponse> {
  if (params.dimensions === undefined) {
    return callOpenAIEmbedding(params);
  }
  const key = `${params.baseUrl ?? ""}\n${params.model}`;
  if (REJECTS_DIMENSIONS.has(key)) {
    return callOpenAIEmbedding({ ...params, dimensions: undefined });
  }
  try {
    return await callOpenAIEmbedding(params);
  } catch (error) {
    if (
      !(error instanceof OpenAIEmbeddingError) ||
      (error.status !== 400 && error.status !== 422)
    ) {
      throw error;
    }
    let response: EmbeddingApiResponse;
    try {
      response = await callOpenAIEmbedding({
        ...params,
        dimensions: undefined,
      });
    } catch {
      throw error;
    }
    const wrongSize = (response.data ?? []).some(
      (item) =>
        Array.isArray(item?.embedding) &&
        item.embedding.length !== params.dimensions,
    );
    if (wrongSize) {
      throw error;
    }
    if (REJECTS_DIMENSIONS.size >= REJECTS_DIMENSIONS_MAX_ENTRIES) {
      REJECTS_DIMENSIONS.clear();
    }
    REJECTS_DIMENSIONS.add(key);
    return response;
  }
}
