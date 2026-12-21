import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { createOpenAI } from "@ai-sdk/openai";
import type * as Wire from "@archestra/nocturne-rs/wire";
import type { SupportedProvider } from "@archestra/shared";
import type { NocturneRunStage } from "@archestra/shared/nocturne";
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
import NocturneRunModel from "@/models/nocturne-run";
import {
  NocturneLostClaim,
  type NocturneRunLease,
} from "@/models/nocturne-write";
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

export type NocturneSource = "dreamer:miner" | "dreamer:run";

/** The model of a nocturne step (Miner, Grouper, Curator) and how it is reached. */
export interface NocturneModel {
  provider: SupportedProvider;
  model: LLMModel;
  modelName: string;
  route: NocturneRoute;
}

/**
 * - `direct`: the key's provider, at the key's base URL (an
 *   Anthropic-compatible gateway takes no cache markers).
 * - `chatgpt`: a ChatGPT subscription's Codex backend, as the LLM proxy calls
 *   it. It takes only streamed calls with `store: false`, refuses
 *   `max_output_tokens`, and takes no cache markers; the calls of one step
 *   share `session` as their prompt cache key.
 */
export type NocturneRoute =
  | {
      kind: "direct";
      baseUrl: string | null;
      maxOutputTokens: number | undefined;
    }
  | { kind: "chatgpt"; session: string };

export interface NocturneModelParams extends NocturneModel {
  source: NocturneSource;
  /** The run the turn is for, and its step that pays for it. */
  run: NocturneRunLease & { stage: NocturneRunStage };
  system: string;
  abortSignal: AbortSignal;
}

/**
 * The model of an LLM key, for the nocturne's own calls. A ChatGPT
 * subscription key calls the Codex backend, as the LLM proxy does; any other
 * key calls its provider. Null when the key is gone. Throws when the key
 * cannot make calls from here (`createDirectLLMModel`).
 */
export async function nocturneModel(params: {
  keyId: string;
  modelName: string;
}): Promise<NocturneModel | null> {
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

export interface NocturneTurnInput {
  messages: ModelMessage[];
  tools?: ToolSet;
  toolChoice?: ToolChoice<ToolSet>;
  /**
   * Breakpoints at the 5-minute TTL: calls follow within minutes and each
   * read refreshes the entry, so a 1-hour write (2x input) buys nothing.
   */
  cache: Wire.ChatTurnRequest["cache"];
}

export interface NocturneToolCall {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

export interface NocturneTurn {
  /** The `interactions` row id of the provider attempt that answered. */
  attemptId: string;
  content: string;
  toolCalls: NocturneToolCall[];
  /** Why the answer ended; `length` is an answer cut short. */
  finishReason: NocturneFinishReason;
  usage: { inputTokens: number; outputTokens: number };
  /**
   * The assistant messages of this turn as the provider SDK returned them,
   * reasoning signatures included: append them to `messages` of the next turn
   * untouched, followed by the tool results.
   */
  providerMeta: ModelMessage[];
}

/**
 * One turn of the nocturne with its model, shown in Logs under its source:
 * `dreamer:miner` for the Miner, `dreamer:run` for the Grouper and the
 * Curator. Logs show the model, the tokens and the cost of each provider
 * attempt, not its text: the prompt holds what a person did in a session, and
 * the answer quotes it.
 *
 * Every provider attempt is one `interactions` row, written before this
 * returns or throws, failed attempts included. The SDK does not retry; this
 * does, on 429, 5xx and network errors, and on an answer the provider ended
 * with an error, each time as a new attempt. Each attempt is admitted by the
 * run first (`NocturneLostClaim`: a worker that lost it sends none of its
 * evidence again), and each answer the provider billed is counted in the run.
 * A failed call throws `NocturneModelFailed`, never the provider's own words.
 */
export async function nocturneChatTurn(
  params: NocturneModelParams & NocturneTurnInput,
): Promise<NocturneTurn> {
  for (let attempt = 1; ; attempt++) {
    await runWrite(() => NocturneRunModel.admit(params.run));
    const attemptId = uuidv7();
    const outcome = await callProvider(attemptId, params);
    const stored = attemptOf(outcome);
    await storeNocturneAttempt(attemptId, params, stored);
    const billed = stored.ok ? stored.usage : stored.billed?.usage;
    if (billed) {
      await runWrite(() =>
        NocturneRunModel.addCall({ ...params.run, usage: billed }),
      );
    }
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
      ? new NocturneModelStopped(
          outcome.result.finishReason,
          outcome.result.rawFinishReason,
        )
      : outcome.error;
    if (
      attempt >= MAX_PROVIDER_ATTEMPTS ||
      !(error instanceof NocturneModelStopped || isTransient(error))
    ) {
      throw new NocturneModelFailed(error);
    }
    await sleep(retryDelayMs(attempt), undefined, {
      signal: params.abortSignal,
    });
  }
}

/**
 * A model call's log row or its count in the run could not be written (or
 * the run not read to admit it): the call may be billed but is not accounted
 * for, so it is the run's failure, never the model's.
 */
export class NocturneStoreFailed extends Error {
  constructor(cause: unknown) {
    super("A model call could not be accounted for", { cause });
    this.name = "NocturneStoreFailed";
  }
}

/**
 * The model call failed: its message says how (HTTP status, finish reason,
 * error name), never the provider's words, which may echo the prompt.
 */
export class NocturneModelFailed extends Error {
  constructor(cause: unknown) {
    super(failureOf(cause), { cause });
    this.name = "NocturneModelFailed";
  }
}

/** The provider ended an answer with an error, or for a reason it did not say. */
class NocturneModelStopped extends Error {
  constructor(
    readonly finishReason: string,
    readonly rawFinishReason?: string,
  ) {
    const raw = safeRawFinishReason(rawFinishReason);
    const suffix = raw && raw !== finishReason ? ` (raw: "${raw}")` : "";
    super(
      `The model provider ended the answer with finish reason "${finishReason}"${suffix}.`,
    );
    this.name = "NocturneModelStopped";
  }
}

// ===== Internal helpers =====

/**
 * One provider attempt as its `interactions` row tells it: the tokens and
 * cost of an answer, or only the kind of failure (provider error bodies may
 * echo the prompt), with what it was billed when the provider answered.
 */
export type NocturneAttempt =
  | {
      ok: true;
      usage: NocturneUsage;
      cost: number | undefined;
      finishReason: NocturneFinishReason;
    }
  | {
      ok: false;
      failure: string;
      billed?: {
        usage: NocturneUsage;
        cost: number | undefined;
      };
    };

/** `inputTokens` counts the whole prompt, cached tokens included. */
interface NocturneUsage {
  inputTokens: number;
  outputTokens: number;
  cache?: NocturneCacheUsage;
}

/** Prompt tokens read from or written to the provider's cache. */
interface NocturneCacheUsage {
  readTokens: number;
  writeTokens: number;
  /** The part of `writeTokens` written at the 1-hour TTL, priced higher. */
  write1hTokens: number;
}

/**
 * Write the redacted row of one attempt, keyed by its id: a write retried
 * after an unacknowledged commit, or a step replayed after a restart, finds
 * its own row and adds none. `nocturneChatTurn` writes its own; the Miner's
 * batch writes one per request it got back.
 */
export async function storeNocturneAttempt(
  attemptId: string,
  params: Pick<NocturneModelParams, "source" | "provider" | "modelName">,
  outcome: NocturneAttempt,
): Promise<void> {
  const row = rowOf(attemptId, params, outcome);
  for (let write = 1; ; write++) {
    try {
      await InteractionModel.record(row);
      return;
    } catch (error) {
      if (write >= MAX_STORE_WRITES) throw new NocturneStoreFailed(error);
      logger.warn(
        { attemptId, error: error instanceof Error ? error.message : error },
        "[nocturne] Retrying the write of a model call's log row",
      );
      await sleep(RETRY_BASE_MS * write);
    }
  }
}

/** A write of the run's: a lost claim stays one, any other failure is `NocturneStoreFailed`. */
async function runWrite(write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (error instanceof NocturneLostClaim) throw error;
    throw new NocturneStoreFailed(error);
  }
}

type GenerateResult = Awaited<ReturnType<typeof generateText<ToolSet>>>;

/** What a turn reads of the provider's answer, streamed or not. */
type ProviderResult = Pick<
  GenerateResult,
  | "text"
  | "toolCalls"
  | "finishReason"
  | "rawFinishReason"
  | "usage"
  | "providerMetadata"
> & { response: Pick<GenerateResult["response"], "messages"> };

type NocturneFinishReason = "stop" | "tool_calls" | "length" | "content_filter";

type AttemptOutcome =
  | {
      ok: true;
      result: ProviderResult;
      cost: number | undefined;
      cache: NocturneCacheUsage;
    }
  | { ok: false; error: unknown };

async function callProvider(
  attemptId: string,
  params: NocturneModelParams & NocturneTurnInput,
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
          "[nocturne] A model call failed",
        );
        return { ok: false, error };
      }
    },
  });
}

async function providerTurn(
  params: NocturneModelParams & NocturneTurnInput,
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
  params: NocturneModelParams & NocturneTurnInput,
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
  try {
    const [
      text,
      toolCalls,
      finishReason,
      rawFinishReason,
      usage,
      providerMetadata,
      response,
    ] = await Promise.all([
      result.text,
      result.toolCalls,
      result.finishReason,
      result.rawFinishReason,
      result.usage,
      result.providerMetadata,
      result.response,
    ]);
    if (failure !== undefined) throw failure;
    return {
      text,
      toolCalls,
      finishReason,
      rawFinishReason,
      usage,
      providerMetadata,
      response: { messages: response.messages },
    };
  } catch (error) {
    throw failure ?? error;
  }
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
 * The turn's messages behind the system prompt, with breakpoints on the
 * messages `cache` names where the provider needs explicit ones (Anthropic,
 * OpenRouter's `anthropic/*`), so the resent prefix is read from the cache
 * instead of billed again. A copy per request: the kept history carries no
 * markers, so they never pile up past the provider's cap.
 */
function withPromptCache(
  params: Pick<NocturneModelParams, "provider" | "modelName" | "system"> &
    NocturneTurnInput,
  baseUrl: string | null,
): ModelMessage[] {
  const system: ModelMessage = { role: "system", content: params.system };
  const { messages } = params;
  // Marked alone, a message is the last one, which the helper always marks
  // when the provider takes markers.
  const mark = (message: ModelMessage) =>
    applyPromptCacheBreakpoints({
      provider: params.provider,
      model: params.modelName,
      messages: [message],
      anthropicNativeEndpoint: isAnthropicNativeEndpoint({
        provider: params.provider,
        model: params.modelName,
        baseUrl,
      }),
      oneHourTtl: false,
    })[0];
  switch (params.cache) {
    case "none":
      return [system, ...messages];
    case "system":
      return [mark(system), ...messages];
    case "system_and_last":
      return [
        mark(system),
        ...messages.slice(0, -1),
        ...messages.slice(-1).map(mark),
      ];
  }
}

function rowOf(
  attemptId: string,
  params: Pick<NocturneModelParams, "source" | "provider" | "modelName">,
  outcome: NocturneAttempt,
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
      id: `nocturne-${attemptId}`,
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
function tokenColumnsOf(usage: NocturneUsage) {
  return {
    inputTokens: uncachedInputTokens(usage),
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cache?.readTokens ?? null,
    cacheWriteTokens: usage.cache?.writeTokens ?? null,
    cacheWrite1hTokens: usage.cache?.write1hTokens ?? null,
  };
}

function uncachedInputTokens(
  usage: Pick<NocturneUsage, "inputTokens" | "cache">,
): number {
  const cached =
    (usage.cache?.readTokens ?? 0) + (usage.cache?.writeTokens ?? 0);
  return Math.max(0, usage.inputTokens - cached);
}

function attemptOf(outcome: AttemptOutcome): NocturneAttempt {
  if (!outcome.ok) return { ok: false, failure: failureOf(outcome.error) };
  const finishReason = finishReasonOf(outcome.result);
  const billed = {
    usage: { ...usageOf(outcome.result), cache: outcome.cache },
    cost: outcome.cost,
  };
  if (finishReason === null) {
    return {
      ok: false,
      failure: failureOf(
        new NocturneModelStopped(
          outcome.result.finishReason,
          outcome.result.rawFinishReason,
        ),
      ),
      billed,
    };
  }
  return { ok: true, ...billed, finishReason };
}

/** `null` when the answer did not end normally: `error`, or `other` (unknown to the SDK). */
function finishReasonOf(result: ProviderResult): NocturneFinishReason | null {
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

function cacheUsageOf(result: ProviderResult): NocturneCacheUsage {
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
  if (error instanceof NocturneModelStopped) return error.message;
  if (APICallError.isInstance(error)) {
    return error.statusCode === undefined
      ? "The model provider could not be reached."
      : `The model provider answered with HTTP ${error.statusCode}.`;
  }
  return error instanceof Error ? error.name : "UnknownError";
}

/** Keep raw finish reasons safe for error messages (short identifier only, never prompt text). */
function safeRawFinishReason(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || !/^[A-Za-z0-9_.:/-]+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/** Exponential backoff with ±25% jitter (~30s total window across 4 retries in prod). */
function retryDelayMs(attempt: number): number {
  const base = RETRY_BASE_MS * 2 ** (attempt - 1);
  const jitter = 0.75 + Math.random() * 0.5;
  return Math.round(base * jitter);
}

const MAX_PROVIDER_ATTEMPTS = 5;
const MAX_STORE_WRITES = 3;
const RETRY_BASE_MS = process.env.VITEST ? 10 : 2_000;

const NOT_STORED =
  "(The nocturne does not keep the text of its calls: it holds what people did in their sessions.)";
