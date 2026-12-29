/**
 * Azure AI Foundry rerank adapter - Cohere rerank deployments
 *
 * Foundry serves Cohere rerank models only at `POST /providers/cohere/v2/rerank`
 * on the resource, with Cohere's v2 wire format: not on the OpenAI routes. A
 * rerank call has no conversation: the query stands in as the user turn, and
 * the ranked indices are the answer. Foundry bills it in input tokens.
 *
 * Authentication is the connection's, as `azure-foundry-client` describes.
 *
 * @see https://learn.microsoft.com/azure/foundry/foundry-models/how-to/use-cohere-rerank
 */
import { buildAzureRerankUrl } from "@/clients/azure-url";
import type {
  Azure,
  ChunkProcessingResult,
  CommonMcpToolDefinition,
  CommonMessage,
  CommonToolCall,
  CommonToolResult,
  CreateClientOptions,
  LLMProvider,
  LLMRequestAdapter,
  LLMResponseAdapter,
  LLMStreamAdapter,
  StreamAccumulatorState,
  UsageView,
} from "@/types";
import { ApiError } from "@/types";
import { azureAdapterFactory } from "./azure";
import {
  createAzureFoundryClient,
  postToFoundryEndpoint,
} from "./azure-foundry-client";

type RerankRequest = Azure.Types.RerankRequest;
type RerankResponse = Azure.Types.RerankResponse;

export const azureRerankAdapterFactory: LLMProvider<
  RerankRequest,
  RerankResponse,
  CommonMessage[],
  never,
  Azure.Types.ChatCompletionsHeaders
> = {
  provider: "azure",
  interactionType: "azure:rerank",
  spanName: "generate_content",

  createRequestAdapter: (request) => new RerankRequestAdapter(request),
  createResponseAdapter: (response) => new RerankResponseAdapter(response),
  createStreamAdapter: () => new RerankStreamAdapter(),

  extractApiKey: azureAdapterFactory.extractApiKey,
  getBaseUrl: azureAdapterFactory.getBaseUrl,

  createClient(apiKey: string | undefined, options: CreateClientOptions) {
    return createAzureFoundryClient(apiKey, options, buildAzureRerankUrl);
  },

  async execute(client, request) {
    return postToFoundryEndpoint<RerankResponse>(client, request);
  },

  async executeStream(): Promise<AsyncIterable<never>> {
    throw new ApiError(400, "Rerank does not support streaming.");
  },

  extractInternalCode: azureAdapterFactory.extractInternalCode,
  extractErrorMessage: azureAdapterFactory.extractErrorMessage,
};

class RerankRequestAdapter implements LLMRequestAdapter<
  RerankRequest,
  CommonMessage[]
> {
  readonly provider = "azure" as const;
  private modifiedModel: string | null = null;

  constructor(private readonly request: RerankRequest) {}

  getModel(): string {
    return this.modifiedModel ?? this.request.model;
  }

  isStreaming(): boolean {
    return false;
  }

  getMessages(): CommonMessage[] {
    return this.getProviderMessages();
  }

  getToolResults(): CommonToolResult[] {
    return [];
  }

  getTools(): CommonMcpToolDefinition[] {
    return [];
  }

  hasTools(): boolean {
    return false;
  }

  getProviderMessages(): CommonMessage[] {
    return [{ role: "user", content: this.request.query }];
  }

  getOriginalRequest(): RerankRequest {
    return this.request;
  }

  setModel(model: string): void {
    this.modifiedModel = model;
  }

  updateToolResult(): void {}

  applyToolResultUpdates(): void {}

  convertToolResultContent(messages: CommonMessage[]): CommonMessage[] {
    return messages;
  }

  toProviderRequest(): RerankRequest {
    return { ...this.request, model: this.getModel() };
  }
}

class RerankResponseAdapter implements LLMResponseAdapter<RerankResponse> {
  readonly provider = "azure" as const;

  constructor(private readonly response: RerankResponse) {}

  getId(): string {
    return this.response.id ?? "";
  }

  getModel(): string {
    return "";
  }

  getText(): string {
    return "";
  }

  getToolCalls(): CommonToolCall[] {
    return [];
  }

  hasToolCalls(): boolean {
    return false;
  }

  getUsage(): UsageView {
    return {
      inputTokens: this.response.meta?.billed_units?.input_tokens ?? 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
  }

  getOriginalResponse(): RerankResponse {
    return this.response;
  }

  getFinishReasons(): string[] {
    return [];
  }

  toRefusalResponse(): RerankResponse {
    return this.response;
  }
}

class RerankStreamAdapter implements LLMStreamAdapter<never, RerankResponse> {
  readonly provider = "azure" as const;

  readonly state: StreamAccumulatorState = {
    responseId: "",
    model: "",
    text: "",
    toolCalls: [],
    rawToolCallEvents: [],
    usage: null,
    stopReason: null,
    timing: { startTime: Date.now(), firstChunkTime: null },
  };

  processChunk(): ChunkProcessingResult {
    throw new Error("Rerank does not support streaming.");
  }

  getSSEHeaders(): Record<string, string> {
    throw new Error("Rerank does not support streaming.");
  }

  formatTextDeltaSSE(): string {
    throw new Error("Rerank does not support streaming.");
  }

  getRawToolCallEvents(): string[] {
    return [];
  }

  formatCompleteTextSSE(): string[] {
    throw new Error("Rerank does not support streaming.");
  }

  formatEndSSE(): string {
    throw new Error("Rerank does not support streaming.");
  }

  toProviderResponse(): RerankResponse {
    throw new Error("Rerank does not support streaming.");
  }
}
