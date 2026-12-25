/**
 * Azure AI Foundry LLM Proxy Adapter - OpenAI-compatible
 *
 * Azure AI Foundry uses an OpenAI-compatible API.
 * The baseURL can be either the full deployment URL:
 *   https://<resource>.openai.azure.com/openai/deployments/<deployment>
 * or the v1 Foundry endpoint:
 *   https://<resource>.services.ai.azure.com/openai/v1
 *
 * This adapter delegates request/response/stream parsing to the OpenAI adapters
 * and only overrides provider-specific configuration.
 */

import { ArchestraInternalErrorCode } from "@archestra/shared";
import type { ReasoningEffortLevel } from "@archestra/shared/model-constants";
import { get } from "lodash-es";
import OpenAIProvider from "openai";
import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
} from "openai/resources/chat/completions/completions";
import {
  getAzureCognitiveServicesBearerTokenProvider,
  getAzureOpenAiBearerTokenProvider,
  isAzureOpenAiEntraIdEnabled,
} from "@/clients/azure-openai-credentials";
import {
  buildAzureDeploymentBaseUrl,
  createAzureFetchWithRequestQuery,
  isAzureOpenAiFirstPartyModelName,
  normalizeAzureApiKey,
  shouldUseAzureOpenAiApiVersion,
} from "@/clients/azure-url";
import config from "@/config";
import { metrics } from "@/observability";
import { azureClaudeChatCompletionsGuidance } from "@/services/azure-model-capabilities";
import type {
  Azure,
  CreateClientOptions,
  LLMProvider,
  LLMRequestAdapter,
  LLMResponseAdapter,
  LLMStreamAdapter,
  OpenAi,
  StreamAccumulatorState,
} from "@/types";
import { ApiError, type AzureIdentity } from "@/types";
import { streamChatCompletionChunks } from "./chat-completions-stream";
import {
  makeOpenAiCompatibleEmbeddingsAdapterFactory,
  OpenAIRequestAdapter,
  OpenAIResponseAdapter,
  OpenAIStreamAdapter,
} from "./openai";
import { PROXY_SDK_MAX_RETRIES } from "./sdk-retry-policy";

// =============================================================================
// TYPE ALIASES
// =============================================================================

type AzureRequest = Azure.Types.ChatCompletionsRequest;
type AzureResponse = Azure.Types.ChatCompletionsResponse;
type AzureMessages = Azure.Types.ChatCompletionsRequest["messages"];
type AzureHeaders = Azure.Types.ChatCompletionsHeaders;
type AzureStreamChunk = Azure.Types.ChatCompletionChunk;

type AzureClient = {
  apiKey: string | undefined;
  azureIdentity?: AzureIdentity | null;
  baseUrl: string | undefined;
  apiVersion: string;
  defaultHeaders: Record<string, string> | undefined;
  fetch: typeof globalThis.fetch | undefined;
  openai: OpenAIProvider;
  backingModel?: string;
};

// =============================================================================
// ADAPTER CLASSES (delegate to OpenAI adapters, override provider)
// =============================================================================

class AzureResponseAdapter implements LLMResponseAdapter<AzureResponse> {
  readonly provider = "azure" as const;
  private delegate: OpenAIResponseAdapter;

  constructor(private readonly response: AzureResponse) {
    this.delegate = new OpenAIResponseAdapter(response);
  }

  getId() {
    return this.delegate.getId();
  }
  getModel() {
    return this.delegate.getModel();
  }
  getText() {
    return (
      this.delegate.getText() ||
      this.response.choices[0]?.message.audio?.transcript ||
      ""
    );
  }
  getToolCalls() {
    return this.delegate.getToolCalls();
  }
  hasToolCalls() {
    return this.delegate.hasToolCalls();
  }
  getUsage() {
    return this.delegate.getUsage();
  }
  getOriginalResponse() {
    return this.delegate.getOriginalResponse();
  }
  getFinishReasons() {
    return this.delegate.getFinishReasons();
  }
  toRefusalResponse(refusalMessage: string, contentMessage: string) {
    return this.delegate.toRefusalResponse(refusalMessage, contentMessage);
  }
  withRewrittenToolCalls(
    toolCalls: Array<{ id: string; name: string; arguments: string }>,
  ) {
    return this.delegate.withRewrittenToolCalls(toolCalls);
  }
}

class AzureStreamAdapter implements LLMStreamAdapter<
  AzureStreamChunk,
  AzureResponse
> {
  readonly provider = "azure" as const;
  private delegate: OpenAIStreamAdapter;
  private audio: {
    id?: string;
    expires_at?: number;
    transcript: string;
  } | null = null;
  private audioChunks: Buffer[] = [];
  private audioBytes = 0;

  constructor(request?: AzureRequest) {
    this.delegate = new OpenAIStreamAdapter({ clientRequest: request });
  }

  get state() {
    return this.delegate.state;
  }

  processChunk(chunk: AzureStreamChunk) {
    const result = this.delegate.processChunk(chunk);
    // The SDK's chunk type does not declare Azure's native audio deltas. They
    // contain model-authored output, even when accompanied by a role preamble.
    const delta = chunk.choices?.[0]?.delta;
    const audio = (
      delta as
        | {
            audio?: {
              id?: string;
              data?: string;
              expires_at?: number;
              transcript?: string;
            };
          }
        | undefined
    )?.audio;
    if (!audio) return result;
    this.audio ??= { transcript: "" };
    if (audio.id) this.audio.id = audio.id;
    if (audio.expires_at !== undefined)
      this.audio.expires_at = audio.expires_at;
    if (audio.transcript) {
      this.audio.transcript += audio.transcript;
      // Native audio has a transcript instead of delta.content; expose it to
      // response policies and logs without duplicating Realtime's text delta.
      if (!delta?.content) this.state.text += audio.transcript;
    }
    if (audio.data) {
      const bytes = Buffer.from(audio.data, "base64");
      this.audioBytes += bytes.length;
      if (this.audioBytes > 16 * 1024 * 1024)
        throw new ApiError(502, "Azure audio output exceeded the size limit.");
      this.audioChunks.push(bytes);
    }
    // Preserve the original audio frame, while leaving tool calls under the
    // delegate's policy gate. A pure audio delta otherwise produces no SSE.
    if (!result.sseData && delta) {
      const { tool_calls: _toolCalls, ...safeDelta } = delta;
      result.sseData = `data: ${JSON.stringify({
        ...chunk,
        // formatEndSSE sends the terminal finish after any held tool calls.
        choices: [
          { ...chunk.choices[0], delta: safeDelta, finish_reason: null },
        ],
      })}\n\n`;
    }
    result.isResponsePreamble = false;
    return result;
  }
  getSSEHeaders() {
    return this.delegate.getSSEHeaders();
  }
  formatTextDeltaSSE(text: string) {
    return this.delegate.formatTextDeltaSSE(text);
  }
  setTextSuffix(getSuffix: (completedText: string) => string) {
    this.delegate.setTextSuffix(getSuffix);
  }
  getRawToolCallEvents() {
    return this.delegate.getRawToolCallEvents();
  }
  prepareResponseReplacement() {
    this.audio = null;
    this.audioChunks = [];
    this.audioBytes = 0;
    this.delegate.prepareResponseReplacement();
  }
  formatCompleteTextSSE(text: string) {
    return this.delegate.formatCompleteTextSSE(text);
  }
  formatToolCallsSSE(toolCalls: StreamAccumulatorState["toolCalls"]) {
    return this.delegate.formatToolCallsSSE(toolCalls);
  }
  formatEndSSE() {
    return this.delegate.formatEndSSE();
  }
  toProviderResponse() {
    const response = this.delegate.toProviderResponse();
    if (this.audio)
      response.choices[0].message.audio = {
        ...this.audio,
        data: Buffer.concat(this.audioChunks).toString("base64"),
      };
    return response;
  }
}

// =============================================================================
// ADAPTER FACTORY
// =============================================================================

export const azureAdapterFactory: LLMProvider<
  AzureRequest,
  AzureResponse,
  AzureMessages,
  AzureStreamChunk,
  AzureHeaders
> = {
  provider: "azure",
  interactionType: "azure:chatCompletions",

  createRequestAdapter(
    request: AzureRequest,
  ): LLMRequestAdapter<AzureRequest, AzureMessages> {
    return new OpenAIRequestAdapter(request, "azure");
  },

  createResponseAdapter(
    response: AzureResponse,
  ): LLMResponseAdapter<AzureResponse> {
    return new AzureResponseAdapter(response);
  },

  createStreamAdapter(
    request?: AzureRequest,
  ): LLMStreamAdapter<AzureStreamChunk, AzureResponse> {
    return new AzureStreamAdapter(request);
  },

  extractApiKey(headers: AzureHeaders): string | undefined {
    return headers.authorization;
  },

  getBaseUrl(): string | undefined {
    return config.llm.azure.baseUrl || undefined;
  },

  spanName: "chat",

  createClient(
    apiKey: string | undefined,
    options: CreateClientOptions,
  ): AzureClient {
    const baseUrl = options.azureRequest?.deployment
      ? (buildAzureDeploymentBaseUrl({
          baseUrl: options.baseUrl,
          deploymentName: options.azureRequest.deployment,
          overrideDeployment: true,
        }) ?? options.baseUrl)
      : options.baseUrl;
    const observableFetch = options.agent
      ? metrics.llm.getObservableFetch("azure", options.agent, options.source)
      : undefined;
    const customFetch = createAzureFetchWithRequestQuery({
      fetch: observableFetch,
      rawQuery: options.azureRequest?.rawQuery,
      abortSignal: options.abortSignal,
    });
    const apiVersion =
      new URLSearchParams(options.azureRequest?.rawQuery).get("api-version") ??
      config.llm.azure.apiVersion;

    if (!apiKey && isAzureOpenAiEntraIdEnabled()) {
      const client = new OpenAIProvider({
        maxRetries: PROXY_SDK_MAX_RETRIES,
        apiKey: getAzureOpenAiBearerTokenProvider(
          baseUrl,
          options.azureIdentity,
        ),
        baseURL: baseUrl,
        defaultQuery: getAzureDefaultQuery(baseUrl),
        fetch: customFetch,
        defaultHeaders: options.defaultHeaders,
      });
      return {
        apiKey,
        azureIdentity: options.azureIdentity,
        baseUrl: baseUrl,
        apiVersion,
        defaultHeaders: options.defaultHeaders,
        fetch: customFetch,
        openai: client,
        backingModel: options.azureBackingModel,
      };
    }

    if (!apiKey) {
      throw new ApiError(401, "API key required for Azure AI Foundry");
    }

    const normalizedApiKey = normalizeAzureApiKey(apiKey);
    if (!normalizedApiKey) {
      throw new ApiError(401, "API key required for Azure AI Foundry");
    }

    const defaultHeaders = {
      ...options.defaultHeaders,
      "api-key": normalizedApiKey,
    };

    const client = new OpenAIProvider({
      maxRetries: PROXY_SDK_MAX_RETRIES,
      apiKey: normalizedApiKey,
      baseURL: baseUrl,
      defaultQuery: getAzureDefaultQuery(baseUrl),
      fetch: customFetch,
      defaultHeaders,
    });

    return {
      apiKey: normalizedApiKey,
      baseUrl: baseUrl,
      apiVersion,
      defaultHeaders,
      fetch: customFetch,
      openai: client,
      backingModel: options.azureBackingModel,
    };
  },

  async execute(
    client: unknown,
    request: AzureRequest,
  ): Promise<AzureResponse> {
    const azureClient = getAzureClientForRequest(client, request.model);
    const azureRequest = {
      ...withAzureMaxCompletionTokens(request, client as AzureClient),
      ...defaultAzureReasoningEffort(
        request,
        (client as AzureClient).backingModel,
      ),
      stream: false,
    } as unknown as ChatCompletionCreateParamsNonStreaming;

    try {
      return (await azureClient.chat.completions.create(
        azureRequest,
      )) as unknown as AzureResponse;
    } catch (error) {
      throw explainUnsupportedChatCompletions({
        error,
        deployment: request.model,
        baseUrl: (client as AzureClient).baseUrl,
      });
    }
  },

  async executeStream(
    client: unknown,
    request: AzureRequest,
  ): Promise<AsyncIterable<AzureStreamChunk>> {
    const azureClient = getAzureClientForRequest(client, request.model);
    const azureRequest = {
      ...withAzureMaxCompletionTokens(request, client as AzureClient),
      ...defaultAzureReasoningEffort(
        request,
        (client as AzureClient).backingModel,
      ),
      stream: true,
      stream_options: { include_usage: true },
    } as unknown as ChatCompletionCreateParamsStreaming;

    try {
      return await streamChatCompletionChunks<AzureStreamChunk>(
        azureClient.chat.completions.create(azureRequest),
      );
    } catch (error) {
      throw explainUnsupportedChatCompletions({
        error,
        deployment: request.model,
        baseUrl: (client as AzureClient).baseUrl,
      });
    }
  },

  extractInternalCode(error: unknown): ArchestraInternalErrorCode | undefined {
    if (get(error, "error.code") === "context_length_exceeded") {
      return ArchestraInternalErrorCode.ContextLengthExceeded;
    }
    return undefined;
  },

  extractErrorMessage(error: unknown): string {
    const azureMessage = get(error, "error.message");
    if (typeof azureMessage === "string") {
      return azureMessage;
    }

    if (error instanceof Error) {
      return error.message;
    }

    return "Internal server error";
  },
};

/** Azure embeddings need Azure authentication and deployment-scoped classic URLs. */
export const azureEmbeddingsAdapterFactory = {
  ...makeOpenAiCompatibleEmbeddingsAdapterFactory(
    "azure",
    () => config.llm.azure.baseUrl || undefined,
  ),
  createClient: azureAdapterFactory.createClient,
  async execute(client: unknown, request: OpenAi.Types.EmbeddingRequest) {
    return getAzureClientForRequest(client, request.model).embeddings.create(
      request as Parameters<OpenAIProvider["embeddings"]["create"]>[0],
    );
  },
};

export function getAzureClientForRequest(
  client: unknown,
  model: string,
  options: {
    /**
     * Use the classic `/openai/deployments/<name>` URL even on a v1 base URL,
     * for models the v1 surface does not serve.
     */
    classicDeployment?: boolean;
  } = {},
): OpenAIProvider {
  const azureClient = client as AzureClient;
  const deploymentBaseUrl = buildAzureDeploymentBaseUrl({
    baseUrl: azureClient.baseUrl,
    deploymentName: model,
    overrideDeployment: options.classicDeployment,
  });

  if (!deploymentBaseUrl || deploymentBaseUrl === azureClient.baseUrl) {
    return azureClient.openai;
  }

  return new OpenAIProvider({
    maxRetries: PROXY_SDK_MAX_RETRIES,
    apiKey:
      azureClient.apiKey ??
      getAzureOpenAiBearerTokenProvider(
        deploymentBaseUrl,
        azureClient.azureIdentity,
      ),
    baseURL: deploymentBaseUrl,
    defaultQuery: getAzureDefaultQuery(deploymentBaseUrl),
    fetch: azureClient.fetch,
    defaultHeaders: azureClient.defaultHeaders,
  });
}

/** The verified backing model of the request's deployment, when known. */
export function getAzureBackingModel(client: unknown): string | undefined {
  return (client as AzureClient).backingModel;
}

/**
 * A client for a route on the resource itself, outside the OpenAI surface,
 * such as `/mai/v1`. It authenticates as the connection does: its API key, or
 * an Entra ID token for the Cognitive Services audience.
 */
export function getAzureResourceRouteClient(
  client: unknown,
  path: string,
): OpenAIProvider {
  const azureClient = client as AzureClient;
  const baseUrl = azureClient.baseUrl || config.llm.azure.baseUrl;
  if (!baseUrl) {
    throw new ApiError(400, "The Azure AI Foundry connection has no base URL.");
  }
  return new OpenAIProvider({
    maxRetries: PROXY_SDK_MAX_RETRIES,
    apiKey:
      azureClient.apiKey ??
      getAzureCognitiveServicesBearerTokenProvider(azureClient.azureIdentity),
    baseURL: `${new URL(baseUrl).origin}${path}`,
    fetch: azureClient.fetch,
    defaultHeaders: azureClient.defaultHeaders,
  });
}

/**
 * Some Foundry models only separate thinking into `reasoning_content` when
 * effort is present. Only Chat Completions backing models with a known default
 * opt in. Deployment aliases are arbitrary, and unknown models delegate to
 * Azure rather than guessing a value they may reject. Do not give older V3/V4
 * builds or new snapshots the legacy `medium` merely because they are DeepSeek;
 * without a confirmed value, the provider controls the effort and output shape.
 */
const AZURE_CHAT_REASONING_DEFAULTS = new Map<string, ReasoningEffortLevel>([
  ["deepseek-r1", "medium"],
  ["mai-ds-r1", "medium"],
  ["deepseek-v4.1-flash", "low"],
  ["deepseek-v4.1-flash-1017", "low"],
]);

function defaultAzureReasoningEffort(
  request: AzureRequest,
  backingModel: string | undefined,
): { reasoning_effort?: ReasoningEffortLevel } {
  if (request.reasoning_effort !== undefined || !backingModel) return {};
  const effort = AZURE_CHAT_REASONING_DEFAULTS.get(backingModel.toLowerCase());
  return effort ? { reasoning_effort: effort } : {};
}

/**
 * Without synced deployment metadata a Claude deployment reaches Foundry's
 * Chat Completions endpoint, whose `404 api_not_supported` says nothing about
 * the endpoint being the problem. Replace it with what to do instead.
 */
function explainUnsupportedChatCompletions(params: {
  error: unknown;
  deployment: string;
  baseUrl: string | undefined;
}): unknown {
  if (get(params.error, "error.code") !== "api_not_supported") {
    return params.error;
  }
  return new ApiError(
    400,
    azureClaudeChatCompletionsGuidance({
      deployment: params.deployment,
      baseUrl: params.baseUrl,
    }),
  );
}

/**
 * Azure's OpenAI reasoning deployments reject `max_tokens` ("Use
 * 'max_completion_tokens' instead"), and clients still send it: the AI SDK
 * only switches fields for model names it knows are reasoning models, which
 * misses newer families. `max_completion_tokens` caps every OpenAI chat model
 * the same way, so send it for OpenAI deployments. Open models keep
 * `max_tokens`, and so do classic endpoints pinned to an api-version that
 * predates `max_completion_tokens`.
 */
function withAzureMaxCompletionTokens(
  request: AzureRequest,
  client: AzureClient,
): AzureRequest {
  const { max_tokens: maxTokens, ...rest } = request;
  if (
    maxTokens == null ||
    request.max_completion_tokens != null ||
    !isAzureOpenAiFirstPartyModelName(request.model) ||
    !azureAcceptsMaxCompletionTokens(client)
  ) {
    return request;
  }
  return { ...rest, max_completion_tokens: maxTokens };
}

function azureAcceptsMaxCompletionTokens(client: AzureClient): boolean {
  // v1 URLs carry no api-version and always accept the field. Dated
  // api-versions compare lexically; the field shipped in 2024-09-01-preview.
  return (
    !shouldUseAzureOpenAiApiVersion(client.baseUrl) ||
    client.apiVersion >= MAX_COMPLETION_TOKENS_API_VERSION
  );
}

const MAX_COMPLETION_TOKENS_API_VERSION = "2024-09-01";

function getAzureDefaultQuery(
  baseUrl: string | undefined,
): Record<string, string> | undefined {
  return shouldUseAzureOpenAiApiVersion(baseUrl)
    ? { "api-version": config.llm.azure.apiVersion }
    : undefined;
}
