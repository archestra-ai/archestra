import { randomUUID } from "node:crypto";
import { createOpenAI } from "@ai-sdk/openai";
import type { SupportedProvider } from "@archestra/shared";
import { generateText, streamText } from "ai";
import { createDirectLLMModel, type LLMModel } from "@/clients/llm-client";
import config from "@/config";
import {
  getProviderChatInteractionType,
  withKbObservability,
} from "@/knowledge-base/kb-interaction";
import { resolveApiKeyFromChatApiKey } from "@/knowledge-base/kb-llm-client";
import { LlmProviderApiKeyModel } from "@/models";
import { getSecretValueForLlmProviderApiKey } from "@/secrets-manager";
import {
  decodeOpenAiCodexCredential,
  type OpenAiCodexCredential,
} from "@/services/openai-codex-credentials";
import { createOpenAiCodexFetch } from "@/services/openai-codex-token";
import {
  defaultMaxOutputTokens,
  resolveModelOutputBudget,
} from "@/utils/llm-resolution";

/** The model of a dreamer step: the Miner's, or the run's. */
export interface DreamerModel {
  provider: SupportedProvider;
  model: LLMModel;
  modelName: string;
  maxOutputTokens: number | undefined;
  /**
   * Set when the key is a ChatGPT subscription: the calls go to its Codex
   * backend, which takes only streamed calls.
   */
  chatgptSession: string | null;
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
      // The Codex backend refuses `max_output_tokens`.
      maxOutputTokens: undefined,
      chatgptSession: session,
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
    maxOutputTokens: defaultMaxOutputTokens(
      resolved.provider,
      await resolveModelOutputBudget({
        provider: resolved.provider,
        modelName,
        chatApiKeyId: keyId,
      }),
    ),
    chatgptSession: null,
  };
}

/**
 * One call of the dreamer to its model, shown in Logs under its source:
 * `dreamer:miner` for the Miner, `dreamer:run` for the Grouper and the
 * Curator. Logs show the model, the tokens and the cost of the call, not its
 * text: the prompt holds what a person did in a session, and the answer
 * quotes it.
 */
export async function dreamerGenerateText(params: {
  source: "dreamer:miner" | "dreamer:run";
  model: DreamerModel;
  system: string;
  prompt: string;
  abortSignal: AbortSignal;
}): Promise<string> {
  const { provider, modelName } = params.model;
  const result = await withKbObservability({
    operationName: "chat",
    provider,
    model: modelName,
    source: params.source,
    type: getProviderChatInteractionType(provider),
    callback: () =>
      params.model.chatgptSession
        ? chatgptText({ ...params, session: params.model.chatgptSession })
        : generateText({
            model: params.model.model,
            system: params.system,
            prompt: params.prompt,
            maxOutputTokens: params.model.maxOutputTokens,
            abortSignal: params.abortSignal,
          }),
    buildInteraction: (response) => {
      const inputTokens = response.usage.inputTokens ?? 0;
      const outputTokens = response.usage.outputTokens ?? 0;
      return {
        request: {
          model: modelName,
          messages: [
            { role: "system" as const, content: NOT_STORED },
            { role: "user" as const, content: NOT_STORED },
          ],
        },
        response: {
          id: `dreamer-${crypto.randomUUID()}`,
          object: "chat.completion" as const,
          created: Math.floor(Date.now() / 1000),
          model: modelName,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant" as const,
                content: NOT_STORED,
                refusal: null,
              },
              finish_reason: "stop" as const,
              logprobs: null,
            },
          ],
          usage: {
            prompt_tokens: inputTokens,
            completion_tokens: outputTokens,
            total_tokens: inputTokens + outputTokens,
          },
        },
        model: modelName,
        inputTokens,
        outputTokens,
      };
    },
  });
  return result.text;
}

// === internal ===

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
 * One call to the Codex backend. It takes only streamed calls with
 * `store: false`, and the system prompt as a developer message, as Codex
 * sends it. The calls of one step share a prompt cache.
 */
async function chatgptText(params: {
  model: DreamerModel;
  system: string;
  prompt: string;
  abortSignal: AbortSignal;
  session: string;
}) {
  let failure: unknown;
  const result = streamText({
    model: params.model.model,
    system: params.system,
    prompt: params.prompt,
    abortSignal: params.abortSignal,
    providerOptions: {
      openai: {
        store: false,
        systemMessageMode: "developer",
        include: ["reasoning.encrypted_content"],
        promptCacheKey: params.session,
      },
    },
    onError: ({ error }) => {
      failure = error;
    },
  });
  try {
    return { text: await result.text, usage: await result.totalUsage };
  } catch (error) {
    throw failure ?? error;
  }
}

const NOT_STORED =
  "(The dreamer does not keep the text of its calls: it holds what people did in their sessions.)";
