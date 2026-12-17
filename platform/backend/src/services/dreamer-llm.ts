import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { createOpenAI } from "@ai-sdk/openai";
import type { SupportedProvider } from "@archestra/shared";
import {
  APICallError,
  generateText,
  type ModelMessage,
  streamText,
  type ToolChoice,
  type ToolSet,
} from "ai";
import { z } from "zod";
import { isAnthropicNativeEndpoint } from "@/clients/anthropic-endpoint";
import { createDirectLLMModel, type LLMModel } from "@/clients/llm-client";
import config from "@/config";
import {
  calculateKbCost,
  getProviderChatInteractionType,
} from "@/knowledge-base/kb-interaction";
import { resolveApiKeyFromChatApiKey } from "@/knowledge-base/kb-llm-client";
import logger from "@/logging";
import { InteractionModel, LlmProviderApiKeyModel } from "@/models";
import { metrics } from "@/observability";
import { startActiveLlmSpan } from "@/observability/tracing/llm";
import { applyPromptCacheBreakpoints } from "@/routes/chat/normalization/apply-prompt-cache";
import { getSecretValueForLlmProviderApiKey } from "@/secrets-manager";
import {
  decodeOpenAiCodexCredential,
  type OpenAiCodexCredential,
} from "@/services/openai-codex-credentials";
import { createOpenAiCodexFetch } from "@/services/openai-codex-token";
import type { InteractionRequest, InteractionResponse } from "@/types";
import {
  defaultMaxOutputTokens,
  resolveModelOutputBudget,
} from "@/utils/llm-resolution";
import { uuidv7 } from "@/utils/uuid";

type DreamerSource = "dreamer:miner" | "dreamer:run";

/** The model of a dreamer step (Miner, Grouper, Curator) and how it is reached. */
export interface DreamerModel {
  provider: SupportedProvider;
  model: LLMModel;
  modelName: string;
  route: DreamerRoute;
}

/**
 * - `direct`: the key's provider, at the key's base URL (an
 *   Anthropic-compatible gateway takes no cache markers).
 * - `chatgpt`: a ChatGPT subscription's Codex backend, as the LLM proxy calls
 *   it. It takes only streamed calls with `store: false`, refuses
 *   `max_output_tokens`, and takes no cache markers; the calls of one step
 *   share `session` as their prompt cache key.
 */
export type DreamerRoute =
  | {
      kind: "direct";
      baseUrl: string | null;
      maxOutputTokens: number | undefined;
    }
  | { kind: "chatgpt"; session: string };

export interface DreamerModelParams extends DreamerModel {
  source: DreamerSource;
  system: string;
  abortSignal: AbortSignal;
}

/**
 * The model of an LLM key, for the dreamer's own calls. A ChatGPT
 * subscription key calls the Codex backend, as the LLM proxy does; any other
 * key calls its provider. Null when the key is gone. Throws when the key
 * cannot make calls from here (`createDirectLLMModel`).
 */
export async function dreamerModel(params: {
  keyId: string;
  modelName: string;
}): Promise<DreamerModel | null> {
  const { keyId, modelName } = params;
  const credential = await chatgptCredential(keyId);
  if (credential) {
    const session = randomUUID();
    return {
      provider: "openai",
      model: chatgptModel({ credential, keyId, modelName, session }),
      modelName,
      route: { kind: "chatgpt", session },
    };
  }
  const resolved = await resolveApiKeyFromChatApiKey(keyId);
  if (!resolved) return null;
  return {
    provider: resolved.provider,
    model: createDirectLLMModel({
      provider: resolved.provider,
      apiKey: resolved.apiKey ?? undefined,
      modelName,
      baseUrl: resolved.baseUrl,
      chatApiKeyId: keyId,
      vertexAiSettings: resolved.vertexAiSettings,
    }),
    modelName,
    route: {
      kind: "direct",
      baseUrl: resolved.baseUrl,
      maxOutputTokens: defaultMaxOutputTokens(
        resolved.provider,
        await resolveModelOutputBudget({
          provider: resolved.provider,
          modelName,
          chatApiKeyId: keyId,
        }),
      ),
    },
  };
}

export interface DreamerTurnInput {
  messages: ModelMessage[];
  tools?: ToolSet;
  toolChoice?: ToolChoice<ToolSet>;
  /**
   * Where the provider's cache breakpoints go, at the 5-minute TTL: calls
   * follow one another within seconds to minutes and each read refreshes the
   * entry for free, so a 1-hour write (2x input, not 1.25x) would buy nothing.
   * - `conversation` marks the system prompt, the newest message and the user
   *   turn before it: for the Curator, whose every turn resends the
   *   conversation so far.
   * - `system` marks the system prompt only: for one-shot stages (Miner,
   *   Grouper), whose instructions are the system prompt and the same for
   *   every call, while the user message is new each call and never read back.
   * - `none` (the default) marks nothing.
   */
  promptCache?: "none" | "system" | "conversation";
}

/**
 * The core's `Prompt` of a one-shot stage: its instructions as the system
 * prompt, the same for every call, and the call's data as the user message.
 */
export type DreamerPrompt = { system: string; user: string };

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

/**
 * A model call's log row could not be written: the call happened (and may be
 * billed) but is not accounted for, so it is never taken as the model failing.
 */
export class DreamerStoreFailed extends Error {
  constructor(cause: unknown) {
    super("The log row of a model call could not be written", { cause });
    this.name = "DreamerStoreFailed";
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
      usage: DreamerUsage;
      cost: number | undefined;
      finishReason: DreamerFinishReason;
    }
  | {
      ok: false;
      failure: string;
      billed?: {
        usage: DreamerUsage;
        cost: number | undefined;
      };
    };

/** `inputTokens` counts the whole prompt, cached tokens included. */
interface DreamerUsage {
  inputTokens: number;
  outputTokens: number;
  cache?: DreamerCacheUsage;
}

/** Prompt tokens read from or written to the provider's cache. */
interface DreamerCacheUsage {
  readTokens: number;
  writeTokens: number;
  /** The part of `writeTokens` written at the 1-hour TTL, priced higher. */
  write1hTokens: number;
}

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
      if (write >= MAX_STORE_WRITES) throw new DreamerStoreFailed(error);
      logger.warn(
        { attemptId, error: error instanceof Error ? error.message : error },
        "[dreamer] Retrying the write of a model call's log row",
      );
      await sleep(RETRY_BASE_MS * write);
    }
  }
}

type GenerateResult = Awaited<ReturnType<typeof generateText<ToolSet>>>;

/** What a turn reads of the provider's answer, streamed or not. */
type ProviderResult = Pick<
  GenerateResult,
  "text" | "toolCalls" | "finishReason" | "usage" | "providerMetadata"
> & { response: Pick<GenerateResult["response"], "messages"> };

type DreamerFinishReason = "stop" | "tool_calls" | "length" | "content_filter";

type AttemptOutcome =
  | {
      ok: true;
      result: ProviderResult;
      cost: number | undefined;
      cache: DreamerCacheUsage;
    }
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
        const result = await providerTurn(params);
        const { inputTokens, outputTokens } = usageOf(result);
        // Cached input has prices of its own: the buckets go apart.
        const cache = cacheUsageOf(result);
        const uncached = uncachedInputTokens({ inputTokens, cache });
        const cost = await calculateKbCost({
          reportedCost: undefined,
          model: params.modelName,
          provider: params.provider,
          inputTokens: uncached,
          outputTokens,
          cacheReadTokens: cache.readTokens,
          cacheWriteTokens: cache.writeTokens,
          cacheWrite1hTokens: cache.write1hTokens,
        });
        metrics.llm.reportKbLlmCall({
          provider: params.provider,
          model: params.modelName,
          inputTokens: uncached,
          outputTokens,
          cacheReadTokens: cache.readTokens,
          cacheWriteTokens: cache.writeTokens,
          durationSeconds: (Date.now() - startTime) / 1000,
          cost,
          source: params.source,
        });
        return { ok: true, result, cost, cache };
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

async function providerTurn(
  params: DreamerModelParams & DreamerTurnInput,
): Promise<ProviderResult> {
  const { route } = params;
  switch (route.kind) {
    case "direct":
      return generateText({
        model: params.model,
        messages: withPromptCache(params, route.baseUrl),
        tools: params.tools,
        toolChoice: params.toolChoice,
        maxOutputTokens: route.maxOutputTokens,
        abortSignal: params.abortSignal,
        maxRetries: 0,
      });
    case "chatgpt":
      return chatgptTurn(params, route.session);
  }
}

/**
 * One turn on the Codex backend: streamed, `store: false`, with the system
 * prompt as a developer message, as Codex sends it, and no cache markers (its
 * cache is keyed by `promptCacheKey`). Nothing is stored, so reasoning comes
 * back encrypted and goes out again with the turn's messages.
 */
async function chatgptTurn(
  params: DreamerModelParams & DreamerTurnInput,
  session: string,
): Promise<ProviderResult> {
  // The stream reports its error here; the result's promises reject with a
  // generic one that would hide the status code the retry reads.
  let failure: unknown;
  const result = streamText({
    model: params.model,
    messages: [{ role: "system", content: params.system }, ...params.messages],
    tools: params.tools,
    toolChoice: params.toolChoice,
    abortSignal: params.abortSignal,
    maxRetries: 0,
    providerOptions: {
      openai: {
        store: false,
        systemMessageMode: "developer",
        include: ["reasoning.encrypted_content"],
        promptCacheKey: session,
      },
    },
    onError: ({ error }) => {
      failure = error;
    },
  });
  let answer: ProviderResult;
  try {
    const [text, toolCalls, finishReason, usage, providerMetadata, response] =
      await Promise.all([
        result.text,
        result.toolCalls,
        result.finishReason,
        result.usage,
        result.providerMetadata,
        result.response,
      ]);
    answer = {
      text,
      toolCalls,
      finishReason,
      usage,
      providerMetadata,
      response: { messages: response.messages },
    };
  } catch (error) {
    throw failure ?? error;
  }
  if (failure !== undefined) throw failure;
  return answer;
}

/**
 * The ChatGPT subscription an LLM key holds, else null.
 * `resolveApiKeyFromChatApiKey` gives no key for one: its callers send the key
 * to the provider as it is.
 */
async function chatgptCredential(
  keyId: string,
): Promise<OpenAiCodexCredential | null> {
  const key = await LlmProviderApiKeyModel.findById(keyId);
  if (key?.provider !== "openai" || !key.secretId) return null;
  const value = await getSecretValueForLlmProviderApiKey(key.secretId);
  return decodeOpenAiCodexCredential(value);
}

/**
 * A model on the Codex backend of a ChatGPT subscription, with the fetch the
 * LLM proxy uses: it swaps in a fresh access token and the ChatGPT headers.
 */
function chatgptModel(params: {
  credential: OpenAiCodexCredential;
  keyId: string;
  modelName: string;
  session: string;
}): LLMModel {
  return createOpenAI({
    // The fetch sends the access token; the client still needs a key.
    apiKey: "chatgpt-oauth",
    baseURL: config.llm.openai.codex.apiBaseUrl,
    fetch: createOpenAiCodexFetch({
      credential: params.credential,
      providerApiKeyId: params.keyId,
      sessionId: params.session,
    }),
  }).responses(params.modelName);
}

/**
 * The turn's messages behind the system prompt; with `promptCache`, with
 * cache breakpoints where the provider needs explicit ones (Anthropic,
 * OpenRouter's `anthropic/*`), so the resent prefix is read from the cache
 * instead of billed again. A copy per request: the kept history carries no
 * markers, so they never pile up past the provider's cap.
 */
function withPromptCache(
  params: Pick<DreamerModelParams, "provider" | "modelName" | "system"> &
    DreamerTurnInput,
  baseUrl: string | null,
): ModelMessage[] {
  const system: ModelMessage = { role: "system", content: params.system };
  const marked = (messages: ModelMessage[]) =>
    applyPromptCacheBreakpoints({
      provider: params.provider,
      model: params.modelName,
      messages,
      anthropicNativeEndpoint: isAnthropicNativeEndpoint({
        provider: params.provider,
        model: params.modelName,
        baseUrl,
      }),
      oneHourTtl: false,
    });
  switch (params.promptCache ?? "none") {
    case "none":
      return [system, ...params.messages];
    // Marked alone, the system prompt is the last (so marked) message.
    case "system":
      return [...marked([system]), ...params.messages];
    case "conversation":
      return marked([system, ...params.messages]);
  }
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
      ...(outcome.billed
        ? tokenColumnsOf(outcome.billed.usage)
        : { inputTokens: 0, outputTokens: 0 }),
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
    ...tokenColumnsOf(outcome.usage),
    cost: outcome.cost?.toFixed(10) ?? null,
  };
}

/** The row keeps uncached input apart from cache reads and writes, as the proxy's rows do. */
function tokenColumnsOf(usage: DreamerUsage) {
  return {
    inputTokens: uncachedInputTokens(usage),
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cache?.readTokens ?? null,
    cacheWriteTokens: usage.cache?.writeTokens ?? null,
    cacheWrite1hTokens: usage.cache?.write1hTokens ?? null,
  };
}

function uncachedInputTokens(
  usage: Pick<DreamerUsage, "inputTokens" | "cache">,
): number {
  const cached =
    (usage.cache?.readTokens ?? 0) + (usage.cache?.writeTokens ?? 0);
  return Math.max(0, usage.inputTokens - cached);
}

function attemptOf(outcome: AttemptOutcome): DreamerAttempt {
  if (!outcome.ok) return { ok: false, failure: failureOf(outcome.error) };
  const finishReason = finishReasonOf(outcome.result);
  if (finishReason === null) {
    return {
      ok: false,
      failure: failureOf(new DreamerModelStopped(outcome.result.finishReason)),
      billed: {
        usage: { ...usageOf(outcome.result), cache: outcome.cache },
        cost: outcome.cost,
      },
    };
  }
  return {
    ok: true,
    usage: { ...usageOf(outcome.result), cache: outcome.cache },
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

function cacheUsageOf(result: ProviderResult): DreamerCacheUsage {
  const details = result.usage.inputTokenDetails;
  const writeTokens = details?.cacheWriteTokens ?? 0;
  // The SDK sums writes of every TTL; Anthropic's raw usage splits them.
  const split = AnthropicCacheSplit.safeParse(
    result.providerMetadata?.anthropic?.usage,
  );
  return {
    readTokens: details?.cacheReadTokens ?? 0,
    writeTokens,
    write1hTokens: split.success
      ? Math.min(
          split.data.cache_creation.ephemeral_1h_input_tokens,
          writeTokens,
        )
      : 0,
  };
}

const AnthropicCacheSplit = z.object({
  cache_creation: z.object({
    ephemeral_1h_input_tokens: z.number().int().nonnegative(),
  }),
});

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
