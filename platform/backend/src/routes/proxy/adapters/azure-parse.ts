/**
 * Azure AI Foundry parse adapter - Cohere parse deployments
 *
 * Foundry serves Cohere parse models only at `POST /providers/cohere/v2/parse`
 * on the resource, with Cohere's v2 wire format. A parse call reads one page
 * image into markdown or layout blocks: the page stands in as the user turn,
 * the markdown as the answer. Foundry bills it per page, not in tokens, so the
 * log records no tokens.
 *
 * Authentication is the connection's, as `azure-foundry-client` describes.
 *
 * @see https://docs.cohere.com/reference/parse
 */
import { buildAzureParseUrl } from "@/clients/azure-url";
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

type ParseRequest = Azure.Types.ParseRequest;
type ParseResponse = Azure.Types.ParseResponse;

export const azureParseAdapterFactory: LLMProvider<
  ParseRequest,
  ParseResponse,
  CommonMessage[],
  never,
  Azure.Types.ChatCompletionsHeaders
> = {
  provider: "azure",
  interactionType: "azure:parse",
  spanName: "generate_content",

  createRequestAdapter: (request) => new ParseRequestAdapter(request),
  createResponseAdapter: (response) => new ParseResponseAdapter(response),
  createStreamAdapter: () => new ParseStreamAdapter(),

  extractApiKey: azureAdapterFactory.extractApiKey,
  getBaseUrl: azureAdapterFactory.getBaseUrl,

  createClient(apiKey: string | undefined, options: CreateClientOptions) {
    return createAzureFoundryClient(apiKey, options, buildAzureParseUrl);
  },

  async execute(client, request) {
    return postToFoundryEndpoint<ParseResponse>(client, request);
  },

  async executeStream(): Promise<AsyncIterable<never>> {
    throw new ApiError(400, "Parse does not support streaming.");
  },

  extractInternalCode: azureAdapterFactory.extractInternalCode,
  extractErrorMessage: azureAdapterFactory.extractErrorMessage,
};

class ParseRequestAdapter implements LLMRequestAdapter<
  ParseRequest,
  CommonMessage[]
> {
  readonly provider = "azure" as const;
  private modifiedModel: string | null = null;

  constructor(private readonly request: ParseRequest) {}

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
    return [{ role: "user", content: describeDocument(this.request) }];
  }

  getOriginalRequest(): ParseRequest {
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

  toProviderRequest(): ParseRequest {
    return { ...this.request, model: this.getModel() };
  }
}

class ParseResponseAdapter implements LLMResponseAdapter<ParseResponse> {
  readonly provider = "azure" as const;

  constructor(private readonly response: ParseResponse) {}

  getId(): string {
    return this.response.id ?? "";
  }

  getModel(): string {
    return "";
  }

  getText(): string {
    return this.response.pages
      .map((page) => page.markdown?.content ?? "")
      .filter(Boolean)
      .join("\n\n");
  }

  getToolCalls(): CommonToolCall[] {
    return [];
  }

  hasToolCalls(): boolean {
    return false;
  }

  getUsage(): UsageView {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
  }

  getOriginalResponse(): ParseResponse {
    return this.response;
  }

  getFinishReasons(): string[] {
    return [];
  }

  toRefusalResponse(): ParseResponse {
    return this.response;
  }
}

class ParseStreamAdapter implements LLMStreamAdapter<never, ParseResponse> {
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
    throw new Error("Parse does not support streaming.");
  }

  getSSEHeaders(): Record<string, string> {
    throw new Error("Parse does not support streaming.");
  }

  formatTextDeltaSSE(): string {
    throw new Error("Parse does not support streaming.");
  }

  getRawToolCallEvents(): string[] {
    return [];
  }

  formatCompleteTextSSE(): string[] {
    throw new Error("Parse does not support streaming.");
  }

  formatEndSSE(): string {
    throw new Error("Parse does not support streaming.");
  }

  toProviderResponse(): ParseResponse {
    throw new Error("Parse does not support streaming.");
  }
}

function describeDocument(request: ParseRequest): string {
  return `[document page: ${request.document.type}]`;
}
