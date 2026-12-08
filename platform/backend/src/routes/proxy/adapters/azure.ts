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

import { ArchestraInternalErrorCode, getDocsUrl } from "@archestra/shared";
import { get } from "lodash-es";
import OpenAIProvider from "openai";
import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
} from "openai/resources/chat/completions/completions";
import {
  getAzureOpenAiBearerTokenProvider,
  isAzureOpenAiEntraIdEnabled,
} from "@/clients/azure-openai-credentials";
import {
  buildAzureDeploymentBaseUrl,
  buildAzureFoundryAnthropicBaseUrl,
  isAzureOpenAiFirstPartyModelName,
  normalizeAzureApiKey,
  shouldUseAzureOpenAiApiVersion,
} from "@/clients/azure-url";
import config from "@/config";
import { metrics } from "@/observability";
import type {
  Azure,
  CreateClientOptions,
  LLMProvider,
  LLMRequestAdapter,
  LLMResponseAdapter,
  LLMStreamAdapter,
  StreamAccumulatorState,
} from "@/types";
import { ApiError } from "@/types";
import type { ReasoningEffort } from "@/types/model";
import {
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
  baseUrl: string | undefined;
  defaultHeaders: Record<string, string> | undefined;
  fetch: typeof globalThis.fetch | undefined;
  openai: OpenAIProvider;
};

// =============================================================================
// ADAPTER CLASSES (delegate to OpenAI adapters, override provider)
// =============================================================================

class AzureRequestAdapter
  implements LLMRequestAdapter<AzureRequest, AzureMessages>
{
  readonly provider = "azure" as const;
  private delegate: OpenAIRequestAdapter;

  constructor(request: AzureRequest) {
    this.delegate = new OpenAIRequestAdapter(request);
  }

  getModel() {
    return this.delegate.getModel();
  }
  isStreaming() {
    return this.delegate.isStreaming();
  }
  getMessages() {
    return this.delegate.getMessages();
  }
  getToolResults() {
    return this.delegate.getToolResults();
  }
  getTools() {
    return this.delegate.getTools();
  }
  hasTools() {
    return this.delegate.hasTools();
  }
  getProviderMessages() {
    return this.delegate.getProviderMessages();
  }
  getOriginalRequest() {
    return this.delegate.getOriginalRequest();
  }
  setModel(model: string) {
    return this.delegate.setModel(model);
  }
  updateToolResult(toolCallId: string, newContent: string) {
    return this.delegate.updateToolResult(toolCallId, newContent);
  }
  applyToolResultUpdates(updates: Record<string, string>) {
    return this.delegate.applyToolResultUpdates(updates);
  }
  convertToolResultContent(messages: AzureMessages) {
    return this.delegate.convertToolResultContent(messages);
  }
  toProviderRequest() {
    return this.delegate.toProviderRequest();
  }
}

class AzureResponseAdapter implements LLMResponseAdapter<AzureResponse> {
  readonly provider = "azure" as const;
  private delegate: OpenAIResponseAdapter;

  constructor(response: AzureResponse) {
    this.delegate = new OpenAIResponseAdapter(response);
  }

  getId() {
    return this.delegate.getId();
  }
  getModel() {
    return this.delegate.getModel();
  }
  getText() {
    return this.delegate.getText();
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

class AzureStreamAdapter
  implements LLMStreamAdapter<AzureStreamChunk, AzureResponse>
{
  readonly provider = "azure" as const;
  private delegate: OpenAIStreamAdapter;

  constructor() {
    this.delegate = new OpenAIStreamAdapter();
  }

  get state() {
    return this.delegate.state;
  }

  processChunk(chunk: AzureStreamChunk) {
    return this.delegate.processChunk(chunk);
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
    return this.delegate.toProviderResponse();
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
    return new AzureRequestAdapter(request);
  },

  createResponseAdapter(
    response: AzureResponse,
  ): LLMResponseAdapter<AzureResponse> {
    return new AzureResponseAdapter(response);
  },

  createStreamAdapter(): LLMStreamAdapter<AzureStreamChunk, AzureResponse> {
    return new AzureStreamAdapter();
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
    const customFetch = options.agent
      ? metrics.llm.getObservableFetch("azure", options.agent, options.source)
      : undefined;

    if (!apiKey && isAzureOpenAiEntraIdEnabled()) {
      const client = new OpenAIProvider({
        maxRetries: PROXY_SDK_MAX_RETRIES,
        apiKey: getAzureOpenAiBearerTokenProvider(options.baseUrl),
        baseURL: options.baseUrl,
        defaultQuery: getAzureDefaultQuery(options.baseUrl),
        fetch: customFetch,
        defaultHeaders: options.defaultHeaders,
      });
      return {
        apiKey,
        baseUrl: options.baseUrl,
        defaultHeaders: options.defaultHeaders,
        fetch: customFetch,
        openai: client,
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
      baseURL: options.baseUrl,
      defaultQuery: getAzureDefaultQuery(options.baseUrl),
      fetch: customFetch,
      defaultHeaders,
    });

    return {
      apiKey: normalizedApiKey,
      baseUrl: options.baseUrl,
      defaultHeaders,
      fetch: customFetch,
      openai: client,
    };
  },

  async execute(
    client: unknown,
    request: AzureRequest,
  ): Promise<AzureResponse> {
    const azureClient = getAzureClientForRequest(client, request.model);
    const azureRequest = {
      ...withAzureMaxCompletionTokens(request, (client as AzureClient).baseUrl),
      ...defaultAzureReasoningEffort(request),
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
      ...withAzureMaxCompletionTokens(request, (client as AzureClient).baseUrl),
      ...defaultAzureReasoningEffort(request),
      stream: true,
      stream_options: { include_usage: true },
    } as unknown as ChatCompletionCreateParamsStreaming;

    let stream: Awaited<ReturnType<typeof azureClient.chat.completions.create>>;
    try {
      stream = await azureClient.chat.completions.create(azureRequest);
    } catch (error) {
      throw explainUnsupportedChatCompletions({
        error,
        deployment: request.model,
        baseUrl: (client as AzureClient).baseUrl,
      });
    }

    return {
      [Symbol.asyncIterator]: async function* () {
        for await (const chunk of stream) {
          yield chunk as AzureStreamChunk;
        }
      },
    };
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

/**
 * Some Foundry models only separate thinking into `reasoning_content` when
 * effort is present. Only deployments named after a model with a known
 * default opt in; every other deployment delegates to Azure rather than
 * guessing a value it may reject (DeepSeek V4.1 Flash rejects `medium`).
 * Never override a value the caller set — an explicit `"none"` must keep
 * meaning "no thinking".
 */
const AZURE_CHAT_REASONING_DEFAULTS = new Map<string, ReasoningEffort>([
  ["deepseek-r1", "medium"],
  ["mai-ds-r1", "medium"],
  ["deepseek-v4.1-flash", "low"],
  ["deepseek-v4.1-flash-1017", "low"],
]);

export function defaultAzureReasoningEffort(request: AzureRequest): {
  reasoning_effort?: ReasoningEffort;
} {
  const existing = (request as { reasoning_effort?: unknown }).reasoning_effort;
  if (existing !== undefined || typeof request.model !== "string") {
    return {};
  }
  const effort = AZURE_CHAT_REASONING_DEFAULTS.get(request.model.toLowerCase());
  return effort ? { reasoning_effort: effort } : {};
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
  baseUrl: string | undefined,
): AzureRequest {
  const { max_tokens: maxTokens, ...rest } = request;
  if (
    maxTokens == null ||
    request.max_completion_tokens != null ||
    !isAzureOpenAiFirstPartyModelName(request.model) ||
    !azureAcceptsMaxCompletionTokens(baseUrl)
  ) {
    return request;
  }
  return { ...rest, max_completion_tokens: maxTokens };
}

function azureAcceptsMaxCompletionTokens(baseUrl: string | undefined): boolean {
  // v1 URLs carry no api-version and always accept the field. Dated
  // api-versions compare lexically; the field shipped in 2024-09-01-preview.
  return (
    !shouldUseAzureOpenAiApiVersion(baseUrl) ||
    config.llm.azure.apiVersion >= MAX_COMPLETION_TOKENS_API_VERSION
  );
}

const MAX_COMPLETION_TOKENS_API_VERSION = "2024-09-01";

/**
 * Microsoft Foundry answers Chat Completions for a Claude deployment with
 * `404 api_not_supported`, which says nothing about the endpoint being the
 * problem. Replace it with what to do instead: Claude on Foundry is served
 * through the Anthropic provider.
 */
function explainUnsupportedChatCompletions(params: {
  error: unknown;
  deployment: string;
  baseUrl: string | undefined;
}): unknown {
  if (get(params.error, "error.code") !== "api_not_supported") {
    return params.error;
  }
  const anthropicBaseUrl =
    buildAzureFoundryAnthropicBaseUrl(params.baseUrl) ??
    "https://<resource>.services.ai.azure.com/anthropic";
  return new ApiError(
    400,
    `Azure deployment "${params.deployment}" does not serve the OpenAI Chat Completions API (Microsoft Foundry answered api_not_supported), which is how Foundry answers for Claude deployments. ` +
      `To use a Claude deployment, add this Foundry resource as an Anthropic provider key with base URL ${anthropicBaseUrl}, map that key on your virtual key, and call "anthropic:${params.deployment}". ` +
      `Setup guide: ${getDocsUrl(ANTHROPIC_FOUNDRY_DOCS_PAGE, "anthropic-on-microsoft-foundry")}`,
  );
}

const ANTHROPIC_FOUNDRY_DOCS_PAGE = "llm-proxy/providers/anthropic";

function getAzureDefaultQuery(
  baseUrl: string | undefined,
): Record<string, string> | undefined {
  return shouldUseAzureOpenAiApiVersion(baseUrl)
    ? { "api-version": config.llm.azure.apiVersion }
    : undefined;
}

function getAzureClientForRequest(
  client: unknown,
  model: string,
): OpenAIProvider {
  const azureClient = client as AzureClient;
  const deploymentBaseUrl = buildAzureDeploymentBaseUrl({
    baseUrl: azureClient.baseUrl,
    deploymentName: model,
  });

  if (!deploymentBaseUrl || deploymentBaseUrl === azureClient.baseUrl) {
    return azureClient.openai;
  }

  return new OpenAIProvider({
    maxRetries: PROXY_SDK_MAX_RETRIES,
    apiKey:
      azureClient.apiKey ??
      getAzureOpenAiBearerTokenProvider(deploymentBaseUrl),
    baseURL: deploymentBaseUrl,
    defaultQuery: getAzureDefaultQuery(deploymentBaseUrl),
    fetch: azureClient.fetch,
    defaultHeaders: azureClient.defaultHeaders,
  });
}
