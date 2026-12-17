import { setTimeout as sleep } from "node:timers/promises";
import type { SupportedProvider } from "@archestra/shared";
import {
  APICallError,
  generateText,
  type ModelMessage,
  type ToolChoice,
  type ToolSet,
} from "ai";
import { isAnthropicNativeEndpoint } from "@/clients/anthropic-endpoint";
import type { LLMModel } from "@/clients/llm-client";
import {
  calculateKbCost,
  getProviderChatInteractionType,
} from "@/knowledge-base/kb-interaction";
import logger from "@/logging";
import { InteractionModel } from "@/models";
import { metrics } from "@/observability";
import { startActiveLlmSpan } from "@/observability/tracing/llm";
import { applyPromptCacheBreakpoints } from "@/routes/chat/normalization/apply-prompt-cache";
import type { InteractionRequest, InteractionResponse } from "@/types";
import { uuidv7 } from "@/utils/uuid";

type DreamerSource = "dreamer:miner" | "dreamer:run";

export interface DreamerModelParams {
  source: DreamerSource;
  provider: SupportedProvider;
  model: LLMModel;
  modelName: string;
  /** The key's base URL: an Anthropic-compatible gateway takes no cache markers. */
  baseUrl: string | null;
  system: string;
  maxOutputTokens: number | undefined;
  abortSignal: AbortSignal;
}

export interface DreamerTurnInput {
  messages: ModelMessage[];
  tools?: ToolSet;
  toolChoice?: ToolChoice<ToolSet>;
}

export interface DreamerToolCall {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

export interface DreamerTurn {
  /** The `interactions` row id of the provider attempt that answered. */
  attemptId: string;
  content: string;
  toolCalls: DreamerToolCall[];
  /** Why the answer ended; `length` is an answer cut short. */
  finishReason: DreamerFinishReason;
  usage: { inputTokens: number; outputTokens: number };
  /**
   * The assistant messages of this turn as the provider SDK returned them,
   * reasoning signatures included: append them to `messages` of the next turn
   * untouched, followed by the tool results.
   */
  providerMeta: ModelMessage[];
}

/**
 * One turn of the dreamer with its model, shown in Logs under its source:
 * `dreamer:miner` for the Miner, `dreamer:run` for the Grouper and the
 * Curator. Logs show the model, the tokens and the cost of each provider
 * attempt, not its text: the prompt holds what a person did in a session, and
 * the answer quotes it.
 *
 * Every provider attempt is one `interactions` row, written before this
 * returns or throws, failed attempts included. The SDK does not retry; this
 * does, on 429, 5xx and network errors, and on an answer the provider ended
 * with an error, each time as a new attempt.
 */
export async function dreamerChatTurn(
  params: DreamerModelParams & DreamerTurnInput,
): Promise<DreamerTurn> {
  for (let attempt = 1; ; attempt++) {
    const attemptId = uuidv7();
    const outcome = await callProvider(attemptId, params);
    await storeDreamerAttempt(attemptId, params, attemptOf(outcome));
    const finishReason = outcome.ok ? finishReasonOf(outcome.result) : null;
    if (outcome.ok && finishReason !== null) {
      const { result } = outcome;
      return {
        attemptId,
        content: result.text,
        toolCalls: result.toolCalls.map(({ toolCallId, toolName, input }) => ({
          toolCallId,
          toolName,
          input,
        })),
        finishReason,
        usage: usageOf(result),
        providerMeta: result.response.messages,
      };
    }
    // An answer the provider ended with an error is a failed attempt, never a
    // normal stop: its text and calls may be cut anywhere.
    const error = outcome.ok
      ? new DreamerModelStopped(outcome.result.finishReason)
      : outcome.error;
    if (
      attempt >= MAX_PROVIDER_ATTEMPTS ||
      !(error instanceof DreamerModelStopped || isTransient(error))
    ) {
      throw error;
    }
    await sleep(RETRY_BASE_MS * 2 ** (attempt - 1), undefined, {
      signal: params.abortSignal,
    });
  }
}

/** The provider ended an answer with an error, or for a reason it did not say. */
class DreamerModelStopped extends Error {
  constructor(readonly finishReason: string) {
    super(
      `The model provider ended the answer with finish reason "${finishReason}".`,
    );
    this.name = "DreamerModelStopped";
  }
}

// ===== Internal helpers =====

/**
 * One provider attempt as its `interactions` row tells it: the tokens and
 * cost of an answer, or only the kind of failure (provider error bodies may
 * echo the prompt), with what it was billed when the provider answered.
 */
export type DreamerAttempt =
  | {
      ok: true;
      usage: { inputTokens: number; outputTokens: number };
      cost: number | undefined;
      finishReason: DreamerFinishReason;
    }
  | {
      ok: false;
      failure: string;
      billed?: {
        usage: { inputTokens: number; outputTokens: number };
        cost: number | undefined;
      };
    };

/**
 * Write the redacted row of one attempt, keyed by its id: a write retried
 * after an unacknowledged commit, or a step replayed after a restart, finds
 * its own row and adds none. `dreamerChatTurn` writes its own; the Miner's
 * batch writes one per request it got back.
 */
export async function storeDreamerAttempt(
  attemptId: string,
  params: Pick<DreamerModelParams, "source" | "provider" | "modelName">,
  outcome: DreamerAttempt,
): Promise<void> {
  const row = rowOf(attemptId, params, outcome);
  for (let write = 1; ; write++) {
    try {
      await InteractionModel.record(row);
      return;
    } catch (error) {
      if (write >= MAX_STORE_WRITES) throw error;
      logger.warn(
        { attemptId, error: error instanceof Error ? error.message : error },
        "[dreamer] Retrying the write of a model call's log row",
      );
      await sleep(RETRY_BASE_MS * write);
    }
  }
}

type ProviderResult = Awaited<ReturnType<typeof generateText<ToolSet>>>;

type DreamerFinishReason = "stop" | "tool_calls" | "length" | "content_filter";

type AttemptOutcome =
  | { ok: true; result: ProviderResult; cost: number | undefined }
  | { ok: false; error: unknown };

async function callProvider(
  attemptId: string,
  params: DreamerModelParams & DreamerTurnInput,
): Promise<AttemptOutcome> {
  const startTime = Date.now();
  return startActiveLlmSpan({
    operationName: "chat",
    provider: params.provider,
    model: params.modelName,
    stream: false,
    source: params.source,
    // Spans would otherwise carry the session text the rows leave out.
    suppressContent: true,
    callback: async (): Promise<AttemptOutcome> => {
      try {
        const result = await generateText({
          model: params.model,
          messages: withPromptCache(params),
          tools: params.tools,
          toolChoice: params.toolChoice,
          maxOutputTokens: params.maxOutputTokens,
          abortSignal: params.abortSignal,
          maxRetries: 0,
        });
        const { inputTokens, outputTokens } = usageOf(result);
        // Cached input has prices of its own: the buckets go apart.
        const details = result.usage.inputTokenDetails;
        const cacheReadTokens = details?.cacheReadTokens ?? 0;
        const cacheWriteTokens = details?.cacheWriteTokens ?? 0;
        const cost = await calculateKbCost({
          reportedCost: undefined,
          model: params.modelName,
          provider: params.provider,
          inputTokens:
            details?.noCacheTokens ??
            Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens),
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
        });
        metrics.llm.reportKbLlmCall({
          provider: params.provider,
          model: params.modelName,
          inputTokens,
          outputTokens,
          durationSeconds: (Date.now() - startTime) / 1000,
          cost,
          source: params.source,
        });
        return { ok: true, result, cost };
      } catch (error) {
        logger.warn(
          { attemptId, failure: failureOf(error) },
          "[dreamer] A model call failed",
        );
        return { ok: false, error };
      }
    },
  });
}

/**
 * The turn's messages behind the system prompt, with cache breakpoints where
 * the provider needs explicit ones (Anthropic, OpenRouter's `anthropic/*`):
 * every Curator turn resends the whole conversation, so its prefix is read
 * from the cache instead of billed again. A copy per request: the kept
 * history carries no markers, so they never pile up past the provider's cap.
 */
function withPromptCache(
  params: Pick<
    DreamerModelParams,
    "provider" | "modelName" | "baseUrl" | "system"
  > &
    DreamerTurnInput,
): ModelMessage[] {
  return applyPromptCacheBreakpoints({
    provider: params.provider,
    model: params.modelName,
    messages: [{ role: "system", content: params.system }, ...params.messages],
    anthropicNativeEndpoint: isAnthropicNativeEndpoint({
      provider: params.provider,
      model: params.modelName,
      baseUrl: params.baseUrl,
    }),
  });
}

function rowOf(
  attemptId: string,
  params: Pick<DreamerModelParams, "source" | "provider" | "modelName">,
  outcome: DreamerAttempt,
) {
  const request = {
    model: params.modelName,
    messages: [
      { role: "system" as const, content: NOT_STORED },
      { role: "user" as const, content: NOT_STORED },
    ],
  };
  const base = {
    id: attemptId,
    profileId: null,
    source: params.source,
    type: getProviderChatInteractionType(params.provider),
    request: request as InteractionRequest,
    model: params.modelName,
  };
  if (!outcome.ok) {
    return {
      ...base,
      response: { error: outcome.failure } as InteractionResponse,
      inputTokens: outcome.billed?.usage.inputTokens ?? 0,
      outputTokens: outcome.billed?.usage.outputTokens ?? 0,
      cost: outcome.billed?.cost?.toFixed(10) ?? null,
    };
  }
  const { inputTokens, outputTokens } = outcome.usage;
  return {
    ...base,
    response: {
      id: `dreamer-${attemptId}`,
      object: "chat.completion" as const,
      created: Math.floor(Date.now() / 1000),
      model: params.modelName,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant" as const,
            content: NOT_STORED,
            refusal: null,
          },
          finish_reason: outcome.finishReason,
          logprobs: null,
        },
      ],
      usage: {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
      },
    } as InteractionResponse,
    inputTokens,
    outputTokens,
    cost: outcome.cost?.toFixed(10) ?? null,
  };
}

function attemptOf(outcome: AttemptOutcome): DreamerAttempt {
  if (!outcome.ok) return { ok: false, failure: failureOf(outcome.error) };
  const finishReason = finishReasonOf(outcome.result);
  if (finishReason === null) {
    return {
      ok: false,
      failure: failureOf(new DreamerModelStopped(outcome.result.finishReason)),
      billed: { usage: usageOf(outcome.result), cost: outcome.cost },
    };
  }
  return {
    ok: true,
    usage: usageOf(outcome.result),
    cost: outcome.cost,
    finishReason,
  };
}

/** `null` when the answer did not end normally: `error`, or `other` (unknown to the SDK). */
function finishReasonOf(result: ProviderResult): DreamerFinishReason | null {
  switch (result.finishReason) {
    case "stop":
      return "stop";
    case "tool-calls":
      return "tool_calls";
    case "length":
      return "length";
    case "content-filter":
      return "content_filter";
    case "error":
    case "other":
      return null;
  }
}

function usageOf(result: ProviderResult) {
  return {
    inputTokens: result.usage.inputTokens ?? 0,
    outputTokens: result.usage.outputTokens ?? 0,
  };
}

/** Rate limits, provider outages and lost connections pass; the rest stays. */
function isTransient(error: unknown): boolean {
  if (!APICallError.isInstance(error)) return false;
  const status = error.statusCode;
  return status === undefined || status === 429 || status >= 500;
}

function failureOf(error: unknown): string {
  if (error instanceof DreamerModelStopped) return error.message;
  if (APICallError.isInstance(error)) {
    return error.statusCode === undefined
      ? "The model provider could not be reached."
      : `The model provider answered with HTTP ${error.statusCode}.`;
  }
  return error instanceof Error ? error.name : "UnknownError";
}

const MAX_PROVIDER_ATTEMPTS = 3;
const MAX_STORE_WRITES = 3;
const RETRY_BASE_MS = 500;

const NOT_STORED =
  "(The dreamer does not keep the text of its calls: it holds what people did in their sessions.)";
