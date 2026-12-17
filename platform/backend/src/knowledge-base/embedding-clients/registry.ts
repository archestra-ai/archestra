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
import { callOpenAIEmbedding } from "./openai";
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

// Ollama/Mistral/vLLM serve a fixed native dimension and reject the OpenAI
// `dimensions` truncation parameter, so drop it before the call.
const OPENAI_WIRE_FIXED_DIMENSION: EmbeddingAdapter = {
  call: withPlaceholderKey(callOpenAIEmbedding, { dropDimensions: true }),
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
 *     mistral, vllm;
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
  vllm: OPENAI_WIRE_FIXED_DIMENSION,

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
