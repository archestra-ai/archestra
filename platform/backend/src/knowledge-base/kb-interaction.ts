import type {
  InteractionSource,
  SupportedProvider,
  SupportedProviderDiscriminator,
} from "@archestra/shared";
import type { Span } from "@opentelemetry/api";
import logger from "@/logging";
import { InteractionModel } from "@/models";
import { metrics } from "@/observability";
import {
  ATTR_ARCHESTRA_COST,
  ATTR_ARCHESTRA_TRIGGER_SOURCE,
  ATTR_GENAI_RESPONSE_MODEL,
  ATTR_GENAI_USAGE_CACHE_CREATION_INPUT_TOKENS,
  ATTR_GENAI_USAGE_CACHE_READ_INPUT_TOKENS,
  ATTR_GENAI_USAGE_INPUT_TOKENS,
  ATTR_GENAI_USAGE_OUTPUT_TOKENS,
} from "@/observability/tracing/attributes";
import { startActiveLlmSpan } from "@/observability/tracing/llm";
import { calculateCost } from "@/routes/proxy/utils/cost-optimization";
import type {
  GenAiOperationName,
  InteractionRequest,
  InteractionResponse,
} from "@/types";

/**
 * Maps a SupportedProvider to its default chat completion interaction type.
 * Used by the reranker since it uses chat completion APIs regardless of provider.
 */
export function getProviderChatInteractionType(
  provider: SupportedProvider,
): SupportedProviderDiscriminator {
  return PROVIDER_CHAT_INTERACTION_TYPE[provider];
}

interface KbInteractionData {
  request: unknown;
  response: unknown;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** USD the provider reports it billed; recorded instead of the price-table estimate. */
  reportedCost?: number;
}

interface KbObservabilityParams<T> {
  operationName: GenAiOperationName;
  provider: SupportedProvider;
  model: string;
  source: InteractionSource;
  type: SupportedProviderDiscriminator;
  /**
   * Connector this call belongs to, or null when no single connector owns it
   * (a batch or query spanning several).
   */
  connectorId?: string | null;
  callback: () => Promise<T>;
  /** Extract interaction data from a successful callback result. */
  buildInteraction: (result: T) => KbInteractionData;
  /** Record billable successful work carried by an otherwise failed call. */
  buildInteractionOnError?: (error: unknown) => KbInteractionData | null;
}

/**
 * Wraps a knowledge base LLM call with OTEL tracing and interaction recording.
 *
 * - Creates an OTEL span covering the callback execution (captures latency)
 * - Records an interaction via InteractionModel.create on success (fire-and-forget)
 * - Can record billable partial work carried by an error before re-throwing it
 */
export async function withKbObservability<T>(
  params: KbObservabilityParams<T>,
): Promise<T> {
  return startActiveLlmSpan({
    operationName: params.operationName,
    provider: params.provider,
    model: params.model,
    stream: false,
    callback: async (span: Span) => {
      span.setAttribute(ATTR_ARCHESTRA_TRIGGER_SOURCE, params.source);

      const startTime = Date.now();
      const recordInteraction = async (interaction: KbInteractionData) => {
        const durationSeconds = (Date.now() - startTime) / 1000;
        span.setAttribute(ATTR_GENAI_RESPONSE_MODEL, interaction.model);
        span.setAttribute(
          ATTR_GENAI_USAGE_INPUT_TOKENS,
          interaction.inputTokens +
            (interaction.cacheReadTokens ?? 0) +
            (interaction.cacheWriteTokens ?? 0),
        );
        span.setAttribute(
          ATTR_GENAI_USAGE_OUTPUT_TOKENS,
          interaction.outputTokens,
        );
        if (interaction.cacheReadTokens) {
          span.setAttribute(
            ATTR_GENAI_USAGE_CACHE_READ_INPUT_TOKENS,
            interaction.cacheReadTokens,
          );
        }
        if (interaction.cacheWriteTokens) {
          span.setAttribute(
            ATTR_GENAI_USAGE_CACHE_CREATION_INPUT_TOKENS,
            interaction.cacheWriteTokens,
          );
        }

        const cost = await calculateKbCost({
          reportedCost: interaction.reportedCost,
          model: interaction.model,
          provider: params.provider,
          inputTokens: interaction.inputTokens,
          outputTokens: interaction.outputTokens,
          cacheReadTokens: interaction.cacheReadTokens ?? 0,
          cacheWriteTokens: interaction.cacheWriteTokens ?? 0,
        });
        if (cost !== undefined) {
          span.setAttribute(ATTR_ARCHESTRA_COST, cost);
        }

        metrics.llm.reportKbLlmCall({
          provider: params.provider,
          model: interaction.model,
          inputTokens: interaction.inputTokens,
          outputTokens: interaction.outputTokens,
          cacheReadTokens: interaction.cacheReadTokens ?? 0,
          cacheWriteTokens: interaction.cacheWriteTokens ?? 0,
          durationSeconds,
          cost,
          source: params.source,
        });
        InteractionModel.record({
          profileId: null,
          connectorId: params.connectorId ?? null,
          source: params.source,
          type: params.type,
          request: interaction.request as InteractionRequest,
          response: interaction.response as InteractionResponse,
          model: interaction.model,
          inputTokens: interaction.inputTokens,
          outputTokens: interaction.outputTokens,
          cacheReadTokens: interaction.cacheReadTokens ?? null,
          cacheWriteTokens: interaction.cacheWriteTokens ?? null,
          cost: cost?.toFixed(10) ?? null,
        }).catch((error) => {
          logger.warn(
            { error: error instanceof Error ? error.message : String(error) },
            `[KB] Failed to record ${params.source} interaction`,
          );
        });
      };

      try {
        const result = await params.callback();
        await recordInteraction(params.buildInteraction(result));
        return result;
      } catch (error) {
        const partialInteraction = params.buildInteractionOnError?.(error);
        if (partialInteraction) {
          await recordInteraction(partialInteraction);
        }
        throw error;
      }
    },
  });
}

/**
 * Builds interaction data for an embedding API call.
 * Strips embedding vectors from the stored response to save space.
 */
export function buildEmbeddingInteraction(params: {
  model: string;
  input: string | string[];
  dimensions: number;
  response: {
    object: string;
    data: Array<{ object: string; embedding: number[]; index: number }>;
    model: string;
    usage: { prompt_tokens: number; total_tokens: number; cost?: number };
  };
}): KbInteractionData {
  const { response } = params;
  return {
    request: {
      model: params.model,
      input: params.input,
      dimensions: params.dimensions,
    },
    response: {
      object: response.object,
      // Store a short, self-describing preview of each vector (the first few
      // values) rather than an empty array, so a successful embed and a
      // degenerate one no longer look identical in the logs. `truncatedFrom`
      // records the full length so it clearly reads as a sample. Only the logged
      // copy is truncated — storage and search use the full vector — and an empty
      // vector stays empty (no marker).
      data: response.data.map((d) => {
        const preview = d.embedding.slice(0, EMBEDDING_LOG_PREVIEW_LENGTH);
        return {
          object: d.object,
          embedding: preview,
          index: d.index,
          ...(d.embedding.length > preview.length
            ? { truncatedFrom: d.embedding.length }
            : {}),
        };
      }),
      model: response.model,
      usage: response.usage,
    },
    model: response.model,
    inputTokens: response.usage.prompt_tokens,
    outputTokens: 0,
    reportedCost: response.usage.cost,
  };
}

// ===== Internal helpers =====

export async function calculateKbCost(params: {
  reportedCost: number | undefined;
  model: string;
  provider: SupportedProvider;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The part of `cacheWriteTokens` written at the 1-hour TTL, priced as such. */
  cacheWrite1hTokens?: number;
}): Promise<number | undefined> {
  if (params.reportedCost !== undefined) {
    return params.reportedCost;
  }
  try {
    return await calculateCost(
      params.model,
      params.inputTokens,
      params.outputTokens,
      params.provider,
      {
        readTokens: params.cacheReadTokens,
        writeTokens: params.cacheWriteTokens,
        write1hTokens: params.cacheWrite1hTokens,
      },
    );
  } catch (error) {
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      "[KB] Failed to calculate cost",
    );
    return undefined;
  }
}

// ===== Internal constants =====

/** How many leading vector values to keep in the logged embedding preview. */
const EMBEDDING_LOG_PREVIEW_LENGTH = 8;

const PROVIDER_CHAT_INTERACTION_TYPE: Record<
  SupportedProvider,
  SupportedProviderDiscriminator
> = {
  // Embeddings-only provider: it has no chat discriminator, and its only
  // interactions are embedding calls, which are logged under this one.
  voyage: "voyage:embeddings",
  // Decisions-only provider: never a knowledge-base chat or embedding model.
  jev: "jev:decisions",
  openai: "openai:chatCompletions",
  archestra: "archestra:chatCompletions",
  gemini: "gemini:generateContent",
  anthropic: "anthropic:messages",
  bedrock: "bedrock:converse",
  cohere: "cohere:chat",
  cerebras: "cerebras:chatCompletions",
  mistral: "mistral:chatCompletions",
  perplexity: "perplexity:chatCompletions",
  groq: "groq:chatCompletions",
  xai: "xai:chatCompletions",
  openrouter: "openrouter:chatCompletions",
  vllm: "vllm:chatCompletions",
  ollama: "ollama:chatCompletions",
  "ollama-native": "ollama-native:chat",
  zhipuai: "zhipuai:chatCompletions",
  deepseek: "deepseek:chatCompletions",
  minimax: "minimax:chatCompletions",
  kimi: "kimi:chatCompletions",
  "kimi-code": "kimi-code:chatCompletions",
  azure: "azure:chatCompletions",
  "github-copilot": "github-copilot:chatCompletions",
  "microsoft-365-copilot": "microsoft-365-copilot:chatCompletions",
};
