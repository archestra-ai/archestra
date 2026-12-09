/**
 * Factory for OpenAI-compatible LLM proxy adapters.
 *
 * Providers whose chat-completions API matches OpenAI's (DeepSeek, GitHub
 * Copilot, …) reuse OpenAI's request/response/stream adapters verbatim — only
 * the provider name, base URL, and client construction differ. This factory
 * builds the whole `LLMProvider` for such a provider so each one is a few lines
 * of configuration instead of a per-method delegation wrapper.
 */
import {
  ArchestraInternalErrorCode,
  type SupportedProvider,
  type SupportedProviderDiscriminator,
} from "@archestra/shared";
import { get } from "lodash-es";
import type OpenAIProvider from "openai";
import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
} from "openai/resources/chat/completions/completions";
import type {
  CreateClientOptions,
  LLMProvider,
  LLMRequestAdapter,
  LLMResponseAdapter,
  LLMStreamAdapter,
  OpenAi,
} from "@/types";
import { streamChatCompletionChunks } from "./chat-completions-stream";
import {
  OpenAIRequestAdapter,
  OpenAIResponseAdapter,
  OpenAIStreamAdapter,
} from "./openai";

// OpenAI-compatible providers reuse OpenAI's wire types (their own type modules
// are OpenAI schemas re-exported with `.passthrough()`), so the adapters are
// structurally identical to OpenAI's.
type Request = OpenAi.Types.ChatCompletionsRequest;
type Response = OpenAi.Types.ChatCompletionsResponse;
type Messages = OpenAi.Types.ChatCompletionsRequest["messages"];
type Headers = OpenAi.Types.ChatCompletionsHeaders;
type StreamChunk = OpenAi.Types.ChatCompletionChunk;

interface OpenAiCompatibleAdapterOptions {
  provider: SupportedProvider;
  interactionType: SupportedProviderDiscriminator;
  getBaseUrl: () => string | undefined;
  createClient: (
    apiKey: string | undefined,
    options: CreateClientOptions,
  ) => OpenAIProvider;
  /** Adapt the outbound wire format for providers with Chat Completions differences. */
  prepareRequest?: (request: Request) => Request;
  /**
   * Override context-overflow detection. The default matches OpenAI's structured
   * `error.code === "context_length_exceeded"`; providers that signal overflow
   * another way supply their own.
   */
  extractInternalCode?: (
    error: unknown,
  ) => ArchestraInternalErrorCode | undefined;
  /**
   * Whether a credential is covered by a flat-rate plan, judged by its format
   * alone (see `resolveInteractionBillingMode`). Omit for metered-only providers.
   */
  isSubscriptionCredential?: (apiKey: string | undefined) => boolean;
}

function defaultExtractInternalCode(
  error: unknown,
): ArchestraInternalErrorCode | undefined {
  if (get(error, "error.code") === "context_length_exceeded") {
    return ArchestraInternalErrorCode.ContextLengthExceeded;
  }
  return undefined;
}

export function createOpenAiCompatibleAdapterFactory(
  options: OpenAiCompatibleAdapterOptions,
): LLMProvider<Request, Response, Messages, StreamChunk, Headers> {
  const {
    provider,
    interactionType,
    getBaseUrl,
    createClient,
    prepareRequest = (request) => request,
    isSubscriptionCredential,
  } = options;

  return {
    provider,
    interactionType,
    spanName: "chat",

    createRequestAdapter(
      request: Request,
    ): LLMRequestAdapter<Request, Messages> {
      return new OpenAIRequestAdapter(request, provider);
    },

    createResponseAdapter(
      response: Response,
      request?: Request,
    ): LLMResponseAdapter<Response> {
      return new OpenAIResponseAdapter(response, {
        provider,
        requestedModel: request?.model,
      });
    },

    createStreamAdapter(
      request?: Request,
    ): LLMStreamAdapter<StreamChunk, Response> {
      return new OpenAIStreamAdapter({ provider, clientRequest: request });
    },

    extractApiKey(headers: Headers): string | undefined {
      return headers.authorization;
    },

    ...(isSubscriptionCredential ? { isSubscriptionCredential } : {}),

    getBaseUrl,

    createClient,

    async execute(client: unknown, request: Request): Promise<Response> {
      const openaiClient = client as OpenAIProvider;
      const params = {
        ...prepareRequest(request),
        stream: false,
      } as unknown as ChatCompletionCreateParamsNonStreaming;
      return openaiClient.chat.completions.create(
        params,
      ) as unknown as Promise<Response>;
    },

    async executeStream(
      client: unknown,
      request: Request,
      onAccepted?: () => void,
    ): Promise<AsyncIterable<StreamChunk>> {
      const openaiClient = client as OpenAIProvider;
      const params = {
        ...prepareRequest(request),
        stream: true,
        stream_options: { include_usage: true },
      } as unknown as ChatCompletionCreateParamsStreaming;
      return streamChatCompletionChunks<StreamChunk>(
        openaiClient.chat.completions.create(params),
        onAccepted,
      );
    },

    extractInternalCode:
      options.extractInternalCode ?? defaultExtractInternalCode,

    extractErrorMessage(error: unknown): string {
      const openaiMessage = get(error, "error.message");
      if (typeof openaiMessage === "string") {
        return openaiMessage;
      }
      if (error instanceof Error) {
        return error.message;
      }
      return "Internal server error";
    },
  };
}
