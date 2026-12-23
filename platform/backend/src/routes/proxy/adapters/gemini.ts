import { ArchestraInternalErrorCode } from "@archestra/shared";
import {
  Behavior,
  type Candidate,
  type GenerateContentConfig,
  type GenerateContentParameters,
  type GenerateContentResponse,
  type GoogleGenAI,
  type HarmCategory,
  type HarmProbability,
  type Part,
  type TrafficType,
} from "@google/genai";
import { get } from "lodash-es";
import { createGoogleGenAIClient } from "@/clients/gemini-client";
import config from "@/config";
import logger from "@/logging";
import { metrics } from "@/observability";
import { geminiUsageTokens } from "@/observability/metrics/llm-usage";
import type {
  ChunkProcessingResult,
  CommonMcpToolDefinition,
  CommonMessage,
  CommonToolCall,
  CommonToolResult,
  CreateClientOptions,
  Gemini,
  LLMProvider,
  LLMRequestAdapter,
  LLMResponseAdapter,
  LLMStreamAdapter,
  StreamAccumulatorState,
  UsageView,
} from "@/types";
import {
  extractCommonMessageText,
  extractCommonToolCallArguments,
} from "@/types";
import { isApprovedAsSent } from "../utils/approved-as-sent";
import {
  hasImageContent,
  isImageTooLarge,
  isMcpImageBlock,
} from "../utils/mcp-image";
import { sanitizeGeminiToolSchema } from "./gemini-schema";
import { GeminiToolNameCodec } from "./gemini-tool-names";

// =============================================================================
// TYPE ALIASES
// =============================================================================

type GeminiRequest = Gemini.Types.GenerateContentRequest;
type GeminiResponse = Gemini.Types.GenerateContentResponse;
type GeminiContents = Gemini.Types.GenerateContentRequest["contents"];
type GeminiHeaders = Gemini.Types.GenerateContentHeaders;
type GeminiStreamChunk = GenerateContentResponse;
type GeminiFunctionResponse = Record<string, unknown> & {
  name: string;
  response: Record<string, unknown>;
};

// Extended request type that includes model (set from URL path parameter)
export interface GeminiRequestWithModel extends GeminiRequest {
  _model?: string;
  _isStreaming?: boolean;
}

// =============================================================================
// REQUEST ADAPTER
// =============================================================================

class GeminiRequestAdapter implements LLMRequestAdapter<
  GeminiRequestWithModel,
  GeminiContents
> {
  readonly provider = "gemini" as const;
  private request: GeminiRequestWithModel;
  private modifiedModel: string | null = null;
  private toolResultUpdates: Record<string, string> = {};

  constructor(request: GeminiRequestWithModel) {
    this.request = request;
  }

  // ---------------------------------------------------------------------------
  // Read Access
  // ---------------------------------------------------------------------------

  getModel(): string {
    return this.modifiedModel ?? this.request._model ?? "gemini-2.5-pro";
  }

  isStreaming(): boolean {
    // Gemini determines streaming by route, not body
    return this.request._isStreaming === true;
  }

  getMessages(): CommonMessage[] {
    const contents = this.request.contents || [];
    logger.debug(
      { contentsCount: contents?.length || 0 },
      "[adapters/gemini] getMessages: starting conversion",
    );
    const commonMessages: CommonMessage[] = [];

    for (const [contentIndex, content] of contents.entries()) {
      const commonMessage: CommonMessage = {
        role: content.role as CommonMessage["role"],
        content: extractCommonMessageText(content),
      };

      // Process parts looking for function responses
      if (content.parts) {
        const toolCalls: CommonToolResult[] = [];

        for (const [partIndex, part] of content.parts.entries()) {
          // Check if this part has the functionResponse property
          if (
            "functionResponse" in part &&
            part.functionResponse &&
            typeof part.functionResponse === "object" &&
            "name" in part.functionResponse &&
            "response" in part.functionResponse
          ) {
            const { functionResponse } = part;
            const id =
              "id" in functionResponse &&
              typeof functionResponse.id === "string"
                ? functionResponse.id
                : syntheticToolCallId(contentIndex, partIndex);

            toolCalls.push({
              id,
              name: functionResponse.name as string,
              arguments: this.findFunctionCallArguments(
                functionResponse.name as string,
                "id" in functionResponse &&
                  typeof functionResponse.id === "string"
                  ? functionResponse.id
                  : undefined,
              ),
              content: functionResponse.response,
              structured: true,
              isError: false,
            });
          }
        }

        if (toolCalls.length > 0) {
          commonMessage.toolCalls = toolCalls;
        }
      }

      commonMessages.push(commonMessage);
    }

    logger.debug(
      { commonMessageCount: commonMessages.length },
      "[adapters/gemini] getMessages: conversion complete",
    );
    return commonMessages;
  }

  getToolResults(): CommonToolResult[] {
    const results: CommonToolResult[] = [];

    for (const [contentIndex, content] of (
      this.request.contents || []
    ).entries()) {
      if (content.parts) {
        for (const [partIndex, part] of content.parts.entries()) {
          if (
            "functionResponse" in part &&
            part.functionResponse &&
            typeof part.functionResponse === "object" &&
            "name" in part.functionResponse &&
            "response" in part.functionResponse
          ) {
            const { functionResponse } = part;
            const id =
              "id" in functionResponse &&
              typeof functionResponse.id === "string"
                ? functionResponse.id
                : syntheticToolCallId(contentIndex, partIndex);

            results.push({
              id,
              name: functionResponse.name as string,
              arguments: this.findFunctionCallArguments(
                functionResponse.name as string,
                "id" in functionResponse &&
                  typeof functionResponse.id === "string"
                  ? functionResponse.id
                  : undefined,
              ),
              content: functionResponse.response,
              isError: false,
            });
          }
        }
      }
    }

    return results;
  }

  /**
   * Arguments of the functionCall paired with a functionResponse. Gemini
   * correlates by `id` when the caller supplies ids, and by function name
   * otherwise (the wire format's own convention), so the lookup prefers an
   * exact id match and falls back to the nearest preceding call of that name.
   */
  private findFunctionCallArguments(
    name: string,
    id: string | undefined,
  ): Record<string, unknown> | undefined {
    const contents = this.request.contents || [];
    let nameMatch: Record<string, unknown> | undefined;
    for (let i = contents.length - 1; i >= 0; i--) {
      for (const part of contents[i].parts || []) {
        if (
          !("functionCall" in part) ||
          !part.functionCall ||
          typeof part.functionCall !== "object"
        ) {
          continue;
        }
        const functionCall = part.functionCall as {
          id?: string;
          name?: string;
          args?: unknown;
        };
        if (id && functionCall.id === id) {
          return extractCommonToolCallArguments(functionCall.args);
        }
        if (functionCall.name === name) {
          nameMatch ??= extractCommonToolCallArguments(functionCall.args);
        }
      }
    }
    return id ? undefined : nameMatch;
  }

  getTools(): CommonMcpToolDefinition[] {
    const tools = this.request.tools;
    if (!tools) return [];

    const toolArray = Array.isArray(tools) ? tools : [tools];
    const result: CommonMcpToolDefinition[] = [];

    for (const tool of toolArray) {
      if (tool.functionDeclarations) {
        for (const fd of tool.functionDeclarations) {
          result.push({
            name: fd.name,
            description: fd.description,
            inputSchema: fd.parameters as Record<string, unknown>,
          });
        }
      }
    }

    return result;
  }

  hasTools(): boolean {
    const tools = this.request.tools;
    if (!tools) return false;
    const toolArray = Array.isArray(tools) ? tools : [tools];
    return toolArray.some(
      (t) => t.functionDeclarations && t.functionDeclarations.length > 0,
    );
  }

  getProviderMessages(): GeminiContents {
    return this.request.contents || [];
  }

  getOriginalRequest(): GeminiRequestWithModel {
    return this.request;
  }

  // ---------------------------------------------------------------------------
  // Modify Access
  // ---------------------------------------------------------------------------

  setModel(model: string): void {
    this.modifiedModel = model;
  }

  updateToolResult(toolCallId: string, newContent: string): void {
    this.toolResultUpdates[toolCallId] = newContent;
  }

  applyToolResultUpdates(updates: Record<string, string>): void {
    Object.assign(this.toolResultUpdates, updates);
  }

  convertToolResultContent(contents: GeminiContents): GeminiContents {
    return contents.map((content) => {
      if (content.role !== "user" || !content.parts) {
        return content;
      }

      const updatedParts = content.parts.map((part) => {
        if (isGeminiFunctionResponsePart(part)) {
          const convertedResponse = convertMcpImageBlocksToGeminiResponse(
            part.functionResponse.response,
          );

          if (!convertedResponse) {
            return part;
          }

          return {
            ...part,
            functionResponse: {
              ...part.functionResponse,
              response: convertedResponse,
            },
          };
        }

        return part;
      });

      return {
        ...content,
        parts: updatedParts,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Build Modified Request
  // ---------------------------------------------------------------------------

  toProviderRequest(): GeminiRequestWithModel {
    let contents = this.request.contents || [];

    // Apply tool result updates inline
    const updateCount = Object.keys(this.toolResultUpdates).length;
    if (updateCount > 0) {
      logger.debug(
        { contentsCount: contents?.length || 0, updateCount },
        "[adapters/gemini] toProviderRequest: applying updates",
      );

      contents = contents.map((content, contentIndex) => {
        // Only process user messages with parts
        if (content.role === "user" && content.parts) {
          const updatedParts = content.parts.map((part, partIndex) => {
            // Check if this part is a function response
            if (
              "functionResponse" in part &&
              part.functionResponse &&
              typeof part.functionResponse === "object" &&
              "name" in part.functionResponse
            ) {
              const { functionResponse } = part;
              const id =
                "id" in functionResponse &&
                typeof functionResponse.id === "string"
                  ? functionResponse.id
                  : syntheticToolCallId(contentIndex, partIndex);

              if (
                Object.hasOwn(this.toolResultUpdates, id) &&
                !isApprovedAsSent({
                  sent: functionResponse.response,
                  approved: this.toolResultUpdates[id],
                })
              ) {
                // Update the function response with sanitized content
                // Spread the original part to preserve top-level fields like
                // thought and thoughtSignature which Gemini 3 requires
                return {
                  ...part,
                  functionResponse: {
                    ...functionResponse,
                    response: {
                      sanitizedContent: this.toolResultUpdates[id],
                    } as Record<string, unknown>,
                  },
                };
              }
            }
            return part;
          });

          return {
            ...content,
            parts: updatedParts,
          };
        }

        return content;
      });
    }

    contents = this.convertToolResultContent(contents);

    // Filter out content entries with empty parts - Gemini API rejects these
    // with INVALID_ARGUMENT. This can happen when the AI SDK produces content
    // entries where all parts were filtered (e.g., empty text in assistant messages).
    contents = contents.filter(
      (content) => content.parts && content.parts.length > 0,
    );

    return {
      ...this.request,
      contents,
      _model: this.getModel(),
    };
  }
}

function isGeminiFunctionResponsePart(
  part: Gemini.Types.MessagePart,
): part is Gemini.Types.MessagePart & {
  functionResponse: GeminiFunctionResponse;
} {
  if (!("functionResponse" in part) || !part.functionResponse) {
    return false;
  }

  if (typeof part.functionResponse !== "object") {
    return false;
  }

  const candidate = part.functionResponse as Record<string, unknown>;
  return typeof candidate.name === "string" && "response" in candidate;
}

function convertMcpImageBlocksToGeminiResponse(
  content: unknown,
): Record<string, unknown> | null {
  if (!Array.isArray(content)) {
    return null;
  }

  if (!hasImageContent(content)) {
    return null;
  }

  const textParts: string[] = [];
  const imageParts: Array<{ mimeType: string; data: string }> = [];
  const imageTooLargePlaceholder = "[Image omitted due to size]";

  for (const item of content) {
    if (typeof item !== "object" || item === null) continue;
    const candidate = item as Record<string, unknown>;

    if (isMcpImageBlock(item)) {
      if (isImageTooLarge(item)) {
        textParts.push(imageTooLargePlaceholder);
        continue;
      }
      const mimeType = item.mimeType ?? "image/png";
      imageParts.push({
        mimeType,
        data: item.data,
      });
    } else if (candidate.type === "text" && "text" in candidate) {
      textParts.push(
        typeof candidate.text === "string"
          ? candidate.text
          : JSON.stringify(candidate),
      );
    }
  }

  if (imageParts.length === 0 && textParts.length === 0) {
    return null;
  }

  const response: Record<string, unknown> = {
    text: textParts.join("\n"),
  };

  if (imageParts.length > 0) {
    response.images = imageParts.map((img) => ({
      inlineData: {
        mimeType: img.mimeType,
        data: img.data,
      },
    }));
  }

  return response;
}

// =============================================================================
// RESPONSE ADAPTER
// =============================================================================

// Policy may remove or reorder calls, but cannot invent a provider call or
// change the candidate/signature to which it belongs.
function approvedGeminiCalls(
  originals: readonly { id: string }[],
  approved: StreamAccumulatorState["toolCalls"],
): Map<string, StreamAccumulatorState["toolCalls"][number]> {
  // An empty approved batch needs no association, including during cleanup
  // of a provider response whose own ids were ambiguous.
  if (approved.length === 0) return new Map();
  const originalIds = new Set(originals.map((call) => call.id));
  const result = new Map(approved.map((call) => [call.id, call]));
  if (
    originalIds.size !== originals.length ||
    result.size !== approved.length ||
    approved.some((call) => !originalIds.has(call.id))
  )
    throw new Error(
      "Cannot associate approved Gemini tool calls with provider calls",
    );
  return result;
}

function rewriteGeminiCalls(
  response: GeminiResponse,
  originals: readonly { id: string }[],
  approved: Map<string, StreamAccumulatorState["toolCalls"][number]>,
): GeminiResponse {
  let next = 0;
  return {
    ...response,
    candidates: response.candidates?.map((candidate) => {
      if (!candidate.content?.parts) return candidate;
      const parts = candidate.content.parts.flatMap((part) => {
        if (!("functionCall" in part) || !part.functionCall) return [part];
        const original = originals[next++];
        const rewritten = original && approved.get(original.id);
        if (!rewritten) return [];
        return [
          {
            ...part,
            functionCall: {
              ...part.functionCall,
              name: rewritten.name,
              args: parseArgs(rewritten.arguments),
            },
          },
        ];
      });
      return { ...candidate, content: { ...candidate.content, parts } };
    }),
  };
}

class GeminiResponseAdapter implements LLMResponseAdapter<GeminiResponse> {
  readonly provider = "gemini" as const;
  private response: GeminiResponse;
  private readonly callIdSeed = Date.now();

  constructor(response: GeminiResponse) {
    this.response = response;
  }

  getId(): string {
    return this.response.responseId ?? `gemini-${Date.now()}`;
  }

  getModel(): string {
    return this.response.modelVersion ?? "gemini-2.5-pro";
  }

  getText(): string {
    const candidate = this.response.candidates?.[0];
    if (!candidate?.content?.parts) return "";

    const textParts = candidate.content.parts
      .filter((part) => "text" in part && part.text)
      .map((part) => ("text" in part ? part.text : ""));

    return textParts.join("");
  }

  getToolCalls(): CommonToolCall[] {
    return (this.response.candidates ?? [])
      .flatMap((candidate) => candidate.content?.parts ?? [])
      .filter((part) => "functionCall" in part && part.functionCall)
      .map((part, index) => {
        const functionCall = (
          part as {
            functionCall: {
              name: string;
              id?: string;
              args?: Record<string, unknown>;
            };
          }
        ).functionCall;
        return {
          id:
            functionCall.id ??
            `gemini-call-${functionCall.name}-${this.callIdSeed + index}`,
          name: functionCall.name,
          arguments: functionCall.args ?? {},
        };
      });
  }

  hasToolCalls(): boolean {
    return (this.response.candidates ?? []).some((candidate) =>
      candidate.content?.parts?.some(
        (part) => "functionCall" in part && part.functionCall,
      ),
    );
  }

  getUsage(): UsageView {
    if (!this.response.usageMetadata) {
      return {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
    }
    const { input, output, cacheRead, cacheWrite, reasoning } =
      geminiUsageTokens(this.response.usageMetadata);
    return {
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      reasoningTokens: reasoning,
    };
  }

  getOriginalResponse(): GeminiResponse {
    return this.response;
  }

  getFinishReasons(): string[] {
    const reason = this.response.candidates?.[0]?.finishReason;
    return reason ? [reason] : [];
  }

  withRewrittenToolCalls(
    toolCalls: Array<{ id: string; name: string; arguments: string }>,
  ): GeminiResponse {
    const originals = this.getToolCalls();
    return rewriteGeminiCalls(
      this.response,
      originals,
      approvedGeminiCalls(originals, toolCalls),
    );
  }

  toRefusalResponse(
    _refusalMessage: string,
    contentMessage: string,
  ): GeminiResponse {
    return {
      ...this.response,
      candidates: [
        {
          content: {
            parts: [{ text: contentMessage }],
            role: "model",
          },
          finishReason: "STOP",
          index: 0,
        },
      ],
    };
  }

  /** The response as one text answer, as a governed child's turn ends. */
  withReplacedText(text: string): GeminiResponse {
    return this.toRefusalResponse("", text);
  }
}

// =============================================================================
// STREAM ADAPTER
// =============================================================================

class GeminiStreamAdapter implements LLMStreamAdapter<
  GeminiStreamChunk,
  GeminiResponse
> {
  readonly provider = "gemini" as const;
  readonly state: StreamAccumulatorState;
  private readonly toolNameCodec: GeminiToolNameCodec;
  private model: string = "";
  private trafficType: TrafficType | undefined;
  private inlineDataParts: Gemini.Types.MessagePart[] = [];
  private candidateParts = new Map<
    number,
    {
      candidate: NonNullable<GeminiResponse["candidates"]>[number];
      parts: Array<{ part: Gemini.Types.MessagePart; toolCallIndex?: number }>;
    }
  >();
  // Set to the refusal text when the streamed response was replaced by a policy
  // refusal, so toProviderResponse persists the refusal (finishReason STOP, no
  // function calls) instead of the blocked tool calls.
  private replacedText: string | null = null;
  private readonly originalToolCalls: StreamAccumulatorState["toolCalls"] = [];
  private readonly callIdSeed = Date.now();

  // Gemini 3 requires thoughtSignature on all model parts when they are
  // sent back as conversation history. Track signatures during streaming
  // so toProviderResponse() can reconstruct parts with proper signatures.
  private thoughtText: string = "";
  private thoughtTextSignature: string | undefined;
  private outputTextSignature: string | undefined;
  private toolCallSignatures: Map<number, string> = new Map();

  constructor(request?: GeminiRequestWithModel) {
    this.toolNameCodec = new GeminiToolNameCodec(request);
    this.state = {
      responseId: "",
      model: "",
      text: "",
      toolCalls: [],
      rawToolCallEvents: [],
      usage: null,
      stopReason: null,
      timing: {
        startTime: Date.now(),
        firstChunkTime: null,
      },
    };
  }

  processChunk(chunk: GeminiStreamChunk): ChunkProcessingResult {
    chunk = this.toolNameCodec.decodeResponse(chunk);
    // Assign fallback indexes before splitting a chunk into visible/held
    // subsets, so a candidate keeps its original position in both frames.
    chunk = {
      ...chunk,
      candidates: chunk.candidates?.map((candidate, index) => ({
        ...candidate,
        index: candidate.index ?? index,
      })),
    } as GeminiStreamChunk;
    if (this.state.timing.firstChunkTime === null) {
      this.state.timing.firstChunkTime = Date.now();
    }

    let sseData: string | null = null;
    let isToolCallChunk = false;
    let isFinal = false;

    // Update state from chunk
    if (chunk.modelVersion) {
      this.state.model = chunk.modelVersion;
      this.model = chunk.modelVersion;
    }

    if (chunk.responseId) {
      this.state.responseId = chunk.responseId;
    }

    // Handle usage metadata
    if (chunk.usageMetadata) {
      this.trafficType = chunk.usageMetadata.trafficType ?? this.trafficType;
      const { input, output, cacheRead, cacheWrite, reasoning } =
        geminiUsageTokens(chunk.usageMetadata);
      this.state.usage = {
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        reasoningTokens: reasoning,
      };
    }

    const candidates = chunk.candidates ?? [];
    if (candidates.length === 0) {
      const hasProtocolMetadata = Boolean(
        chunk.promptFeedback || chunk.usageMetadata,
      );
      return {
        sseData: hasProtocolMetadata
          ? `data: ${JSON.stringify(sdkResponseToRestResponse(chunk, this.model))}\n\n`
          : null,
        isToolCallChunk: false,
        isFinal: false,
      };
    }

    // Keep the signed parts associated with their candidate for audit records.
    // Tool indexes follow arrival order, just like the shared policy batch.
    let toolCallIndex = this.state.toolCalls.length;
    for (const [position, candidate] of (
      sdkResponseToRestResponse(chunk, this.model).candidates ?? []
    ).entries()) {
      const index = candidate.index ?? position;
      const previous = this.candidateParts.get(index);
      const parts = previous?.parts ?? [];
      for (const part of candidate.content?.parts ?? []) {
        parts.push({
          part,
          ...("functionCall" in part && part.functionCall
            ? { toolCallIndex: toolCallIndex++ }
            : {}),
        });
      }
      this.candidateParts.set(index, {
        candidate: { ...previous?.candidate, ...candidate, index },
        parts,
      });
    }

    // Every candidate must participate in policy evaluation before its calls
    // can reach the client.
    for (const part of candidates.flatMap(
      (candidate) => candidate.content?.parts ?? [],
    )) {
      // Handle text content
      if (part.text) {
        // Track thought vs output text separately for proper signature preservation.
        // Gemini 3 requires thoughtSignature on all model parts in conversation history.
        if (part.thought) {
          this.thoughtText += part.text;
          if (part.thoughtSignature) {
            this.thoughtTextSignature = part.thoughtSignature;
          }
        } else {
          if (part.thoughtSignature) {
            this.outputTextSignature = part.thoughtSignature;
          }
        }
        // state.text accumulates all text (thought + output) for backward compatibility
        this.state.text += part.text;
        // Convert SDK chunk to REST format for streaming
        const restChunk = sdkResponseToRestResponse(chunk, this.model);
        sseData = `data: ${JSON.stringify(restChunk)}\n\n`;
      }

      // Handle inline data (images generated by Gemini)
      if ("inlineData" in part && part.inlineData) {
        // Store for later reconstruction in toProviderResponse
        // sdkPartToRestPart preserves thoughtSignature on inline data parts
        this.inlineDataParts.push(
          sdkPartToRestPart(part as Parameters<typeof sdkPartToRestPart>[0]),
        );
        // Convert SDK chunk to REST format and pass through
        const restChunk = sdkResponseToRestResponse(chunk, this.model);
        sseData = `data: ${JSON.stringify(restChunk)}\n\n`;
      }

      // Handle function calls
      if (part.functionCall) {
        const functionCall = part.functionCall;
        const toolCallIndex = this.state.toolCalls.length;
        this.state.toolCalls.push({
          id:
            functionCall.id ??
            `gemini-call-${functionCall.name}-${this.callIdSeed + toolCallIndex}`,
          name: functionCall.name ?? "",
          arguments: JSON.stringify(functionCall.args ?? {}),
        });
        this.originalToolCalls.push({ ...this.state.toolCalls[toolCallIndex] });
        // Track thoughtSignature for function call parts (required by Gemini 3)
        if (part.thoughtSignature) {
          this.toolCallSignatures.set(toolCallIndex, part.thoughtSignature);
        }
        isToolCallChunk = true;
      }
    }

    if (isToolCallChunk) {
      sseData = null;
      // Split every candidate, preserving its index and signed parts. A frame
      // is held once regardless of how many calls or candidates it contains.
      const heldCandidates = candidates.flatMap((candidate) => {
        const parts =
          candidate.content?.parts?.filter((part) => part.functionCall) ?? [];
        return parts.length
          ? [{ ...candidate, content: { ...candidate.content, parts } }]
          : [];
      });
      this.state.rawToolCallEvents.push({
        ...chunk,
        candidates: heldCandidates,
      });
      const visibleCandidates = candidates.flatMap((candidate) => {
        const parts =
          candidate.content?.parts?.filter((part) => !part.functionCall) ?? [];
        const hasCalls = candidate.content?.parts?.some(
          (part) => part.functionCall,
        );
        if (!hasCalls) return [candidate];
        return parts.length
          ? [
              {
                ...candidate,
                content: { ...candidate.content, parts },
                finishReason: undefined,
              },
            ]
          : [];
      });
      if (visibleCandidates.length > 0) {
        const visibleChunk = {
          ...chunk,
          candidates: visibleCandidates,
        } as GeminiStreamChunk;
        sseData = `data: ${JSON.stringify(sdkResponseToRestResponse(visibleChunk, this.model))}\n\n`;
      }
    }

    for (const candidate of candidates) {
      if (
        candidate.finishReason &&
        candidate.finishReason !== "FINISH_REASON_UNSPECIFIED"
      ) {
        this.state.stopReason = candidate.finishReason;
        isFinal = true;
      }
    }
    // Gemini can send terminal metadata without a renderable content part.
    if (isFinal && !sseData && !isToolCallChunk) {
      sseData = `data: ${JSON.stringify(sdkResponseToRestResponse(chunk, this.model))}\n\n`;
    }

    return { sseData, isToolCallChunk, isFinal };
  }

  getSSEHeaders(): Record<string, string> {
    return {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    };
  }

  formatTextDeltaSSE(text: string): string {
    const chunk: GeminiResponse = {
      candidates: [
        {
          content: {
            parts: [{ text }],
            role: "model",
          },
          finishReason: undefined,
          index: 0,
        },
      ],
      modelVersion: this.state.model,
    };
    return `data: ${JSON.stringify(chunk)}\n\n`;
  }

  getRawToolCallEvents(): string[] {
    return this.state.rawToolCallEvents.map((event) => {
      const restChunk = sdkResponseToRestResponse(
        event as GenerateContentResponse,
        this.model,
      );
      return `data: ${JSON.stringify(restChunk)}\n\n`;
    });
  }

  formatToolCallsSSE(toolCalls: StreamAccumulatorState["toolCalls"]): string[] {
    const approved = approvedGeminiCalls(this.originalToolCalls, toolCalls);
    let offset = 0;
    return this.state.rawToolCallEvents.map((event) => {
      const response = sdkResponseToRestResponse(
        event as GeminiStreamChunk,
        this.model,
      );
      const count =
        response.candidates?.reduce(
          (total, candidate) =>
            total +
            (candidate.content?.parts?.filter(
              (part) => "functionCall" in part && part.functionCall,
            ).length ?? 0),
          0,
        ) ?? 0;
      const rewritten = rewriteGeminiCalls(
        response,
        this.originalToolCalls.slice(offset, offset + count),
        approved,
      );
      offset += count;
      return `data: ${JSON.stringify(rewritten)}\n\n`;
    });
  }

  formatCompleteTextSSE(text: string): string[] {
    this.replacedText = text;
    const chunk: GeminiResponse = {
      candidates: [
        {
          content: {
            parts: [{ text }],
            role: "model",
          },
          finishReason: "STOP",
          index: 0,
        },
      ],
      modelVersion: this.state.model || "gemini-2.5-pro",
      responseId: this.state.responseId || `gemini-${Date.now()}`,
    };
    return [`data: ${JSON.stringify(chunk)}\n\n`];
  }

  /**
   * Nothing: Gemini's stream ends with the connection. OpenAI's `[DONE]` is
   * not JSON, and a client that parses each event fails on it (Antigravity).
   */
  formatEndSSE(): string {
    return "";
  }

  toProviderResponse(): GeminiResponse {
    const parts: Gemini.Types.MessagePart[] = [];

    // Add thought text part if present (separate from output text).
    // Gemini 3 requires thoughtSignature on all model parts when they are
    // sent back as conversation history in subsequent turns.
    if (this.thoughtText) {
      parts.push({
        text: this.thoughtText,
        thought: true,
        ...(this.thoughtTextSignature
          ? { thoughtSignature: this.thoughtTextSignature }
          : {}),
      });
    }

    // Add output text if present (non-thought text only)
    const outputText = this.state.text.slice(this.thoughtText.length);
    if (outputText) {
      parts.push({
        text: outputText,
        ...(this.outputTextSignature
          ? { thoughtSignature: this.outputTextSignature }
          : {}),
      });
    }

    // Add inline data parts (images) - already include thoughtSignature from sdkPartToRestPart
    for (const inlineDataPart of this.inlineDataParts) {
      parts.push(inlineDataPart);
    }

    // Add function calls with thoughtSignature preserved.
    //
    // Skipped entirely when a refusal replaced the response: those calls were
    // held back and never reached the client, so recording them would describe
    // a turn that did not happen — and would leave a record owing function
    // responses that nothing will ever send.
    const approved = approvedGeminiCalls(
      this.originalToolCalls,
      this.state.toolCalls,
    );
    // Native frames retain provider order even when policy reorders its batch.
    const emittedToolCalls =
      this.replacedText === null
        ? this.originalToolCalls.flatMap((original) => {
            const call = approved.get(original.id);
            return call ? [call] : [];
          })
        : [];
    for (let i = 0; i < emittedToolCalls.length; i++) {
      const toolCall = emittedToolCalls[i];
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = JSON.parse(toolCall.arguments);
      } catch {
        // Keep empty object if parse fails
      }

      const signature = this.toolCallSignatures.get(
        this.originalToolCalls.findIndex(
          (original) => original.id === toolCall.id,
        ),
      );
      parts.push({
        functionCall: {
          id: toolCall.id,
          name: toolCall.name,
          args: parsedArgs,
        },
        ...(signature ? { thoughtSignature: signature } : {}),
      });
    }

    // A refusal does not erase what the model already said — its thought and
    // answer text streamed as they arrived, and the refusal was appended after
    // them, so the client holds all of it. Recording the refusal alone drops
    // the model's own output from the record, and whatever reads the turn back
    // later then sees a turn in which the model never spoke.
    if (this.replacedText !== null) {
      parts.push({ text: this.replacedText });
    }

    const separateCandidates =
      this.candidateParts.size > 1 ||
      (this.candidateParts.size === 1 && !this.candidateParts.has(0))
        ? [...this.candidateParts.entries()].map(
            ([index, { candidate, parts }]) => {
              const candidateParts = parts.flatMap(
                ({ part, toolCallIndex }) => {
                  if (toolCallIndex === undefined) return [part];
                  if (this.replacedText !== null) return [];
                  const call = approved.get(
                    this.originalToolCalls[toolCallIndex].id,
                  );
                  if (!call) return []; // Disconnect cleanup discarded this held call.
                  return [
                    {
                      ...part,
                      functionCall: {
                        ...("functionCall" in part ? part.functionCall : {}),
                        name: call.name,
                        args: parseArgs(call.arguments),
                      },
                    },
                  ];
                },
              );
              if (index === 0 && this.replacedText !== null)
                candidateParts.push({ text: this.replacedText });
              return {
                ...candidate,
                content: {
                  ...candidate.content,
                  role: "model",
                  parts: candidateParts,
                },
                ...(this.replacedText !== null
                  ? { finishReason: "STOP" as const }
                  : {}),
              };
            },
          )
        : null;
    if (
      separateCandidates &&
      this.replacedText !== null &&
      !this.candidateParts.has(0)
    ) {
      separateCandidates.unshift({
        index: 0,
        content: { role: "model", parts: [{ text: this.replacedText }] },
        finishReason: "STOP",
      });
    }

    return {
      candidates: separateCandidates ?? [
        {
          content: {
            parts,
            role: "model",
          },
          finishReason:
            this.replacedText !== null
              ? "STOP"
              : ((this.state.stopReason as Gemini.Types.FinishReason) ??
                "STOP"),
          index: 0,
        },
      ],
      // `state.usage.inputTokens` is net of the cache read (see processChunk
      // above, which subtracts `cachedContentTokenCount`), so this recombines
      // it into a gross `promptTokenCount` and republishes the cache read via
      // `cachedContentTokenCount` — otherwise a heavily cached turn reports
      // only the uncached remainder as its entire prompt. Built-in tool
      // tokens (`toolUsePromptTokenCount`) are folded into the input too, so
      // they land in `promptTokenCount` here and `totalTokenCount` stays whole.
      usageMetadata: this.state.usage
        ? {
            ...(this.trafficType ? { trafficType: this.trafficType } : {}),
            promptTokenCount:
              this.state.usage.inputTokens +
              (this.state.usage.cacheReadTokens ?? 0),
            // `outputTokens` includes thinking (see geminiUsageTokens); split
            // it back into Gemini's two fields.
            candidatesTokenCount:
              this.state.usage.outputTokens -
              (this.state.usage.reasoningTokens ?? 0),
            ...(this.state.usage.reasoningTokens
              ? { thoughtsTokenCount: this.state.usage.reasoningTokens }
              : {}),
            totalTokenCount:
              this.state.usage.inputTokens +
              (this.state.usage.cacheReadTokens ?? 0) +
              this.state.usage.outputTokens,
            ...(this.state.usage.cacheReadTokens
              ? { cachedContentTokenCount: this.state.usage.cacheReadTokens }
              : {}),
          }
        : undefined,
      modelVersion: this.state.model,
      responseId: this.state.responseId || `gemini-${Date.now()}`,
    };
  }
}

// =============================================================================
// ADAPTER FACTORY
// =============================================================================

// =============================================================================
// GEMINI FORMAT CONVERSION UTILITIES
// =============================================================================

/**
 * Identifier for a `functionResponse` the client sent without one — optional in
 * Gemini's API and omitted by the AI SDK, so most requests need it. Tool results
 * are read in one pass over the request and their replacements written back in
 * another, so this has to be derived from something both passes
 * observe: the response's position in the request.
 */
function syntheticToolCallId(contentIndex: number, partIndex: number): string {
  return `gemini-tool-${contentIndex}-${partIndex}`;
}

/**
 * Convert SDK Part format to REST API MessagePart format
 */
function sdkPartToRestPart(sdkPart: Part): Gemini.Types.MessagePart {
  // Text part
  if (sdkPart.text !== undefined) {
    return {
      text: sdkPart.text,
      thought: sdkPart.thought,
      thoughtSignature: sdkPart.thoughtSignature,
      metadata: sdkPart.videoMetadata,
    };
  }

  // Function call part
  if (sdkPart.functionCall !== undefined) {
    return {
      functionCall: {
        name: sdkPart.functionCall.name ?? "unknown_function",
        id: sdkPart.functionCall.id,
        args: sdkPart.functionCall.args,
      },
      thought: sdkPart.thought,
      thoughtSignature: sdkPart.thoughtSignature,
      metadata: sdkPart.videoMetadata,
    };
  }

  // Function response part
  if (sdkPart.functionResponse !== undefined) {
    return {
      functionResponse: {
        name: sdkPart.functionResponse.name ?? "unknown_function",
        id: sdkPart.functionResponse.id,
        response: sdkPart.functionResponse.response || {},
        willContinue: sdkPart.functionResponse.willContinue,
        scheduling: sdkPart.functionResponse.scheduling,
      },
      thought: sdkPart.thought,
      thoughtSignature: sdkPart.thoughtSignature,
      metadata: sdkPart.videoMetadata,
    };
  }

  // Inline data part
  if (sdkPart.inlineData !== undefined) {
    return {
      inlineData: {
        mimeType: sdkPart.inlineData.mimeType,
        data: sdkPart.inlineData.data ?? "unknown_data",
      },
      thought: sdkPart.thought,
      thoughtSignature: sdkPart.thoughtSignature,
      metadata: sdkPart.videoMetadata,
    };
  }

  // File data part
  if (sdkPart.fileData !== undefined) {
    return {
      fileData: {
        mimeType: sdkPart.fileData.mimeType ?? "",
        fileUri: sdkPart.fileData.fileUri ?? "",
      },
      thought: sdkPart.thought,
      thoughtSignature: sdkPart.thoughtSignature,
      metadata: sdkPart.videoMetadata,
    };
  }

  // Executable code part
  if (sdkPart.executableCode !== undefined) {
    return {
      language:
        sdkPart.executableCode.language || ("LANGUAGE_UNSPECIFIED" as const),
      executableCode: {
        code: sdkPart.executableCode.code ?? "",
      },
      thought: sdkPart.thought,
      thoughtSignature: sdkPart.thoughtSignature,
      metadata: sdkPart.videoMetadata,
    };
  }

  // Code execution result part
  if (sdkPart.codeExecutionResult !== undefined) {
    return {
      codeExecutionResult: {
        outcome:
          sdkPart.codeExecutionResult.outcome ||
          ("OUTCOME_UNSPECIFIED" as const),
        output: sdkPart.codeExecutionResult.output,
      },
      thought: sdkPart.thought,
      thoughtSignature: sdkPart.thoughtSignature,
      metadata: sdkPart.videoMetadata,
    };
  }

  // Fallback - return text part with empty text
  return {
    text: "",
  };
}

/**
 * Convert SDK Candidate format to REST API Candidate format
 */
function sdkCandidateToRestCandidate(
  sdkCandidate: Candidate,
  position = 0,
): Gemini.Types.Candidate {
  return {
    content: {
      role: sdkCandidate.content?.role || "model",
      parts: sdkCandidate.content?.parts?.map(sdkPartToRestPart) || [],
    },
    finishReason: sdkCandidate.finishReason,
    safetyRatings: sdkCandidate.safetyRatings
      ?.filter(
        (
          rating,
        ): rating is {
          category: HarmCategory;
          probability: HarmProbability;
          blocked?: boolean;
        } => rating.category !== undefined && rating.probability !== undefined,
      )
      .map((rating) => ({
        category: rating.category,
        probability: rating.probability,
        blocked: rating.blocked,
      })) as Gemini.Types.Candidate["safetyRatings"],
    citationMetadata: sdkCandidate.citationMetadata?.citations
      ? ({
          citationSources: sdkCandidate.citationMetadata.citations.map(
            (source) => ({
              startIndex: source.startIndex,
              endIndex: source.endIndex,
              uri: source.uri,
              license: source.license,
            }),
          ),
        } as Gemini.Types.Candidate["citationMetadata"])
      : undefined,
    tokenCount: sdkCandidate.tokenCount,
    groundingMetadata: sdkCandidate.groundingMetadata,
    avgLogprobs: sdkCandidate.avgLogprobs,
    logprobsResult: sdkCandidate.logprobsResult,
    index: sdkCandidate.index ?? position,
    finishMessage: sdkCandidate.finishMessage,
  } as Gemini.Types.Candidate;
}

/**
 * Convert SDK GenerateContentResponse to REST API GenerateContentResponse
 */
function sdkResponseToRestResponse(
  sdkResponse: GenerateContentResponse,
  modelName: string,
): Gemini.Types.GenerateContentResponse {
  return {
    candidates: sdkResponse.candidates?.map(sdkCandidateToRestCandidate) || [],
    promptFeedback: sdkResponse.promptFeedback
      ? {
          blockReason: sdkResponse.promptFeedback.blockReason,
          safetyRatings:
            sdkResponse.promptFeedback.safetyRatings
              ?.filter(
                (
                  rating,
                ): rating is {
                  category: HarmCategory;
                  probability: HarmProbability;
                  blocked?: boolean;
                } =>
                  rating.category !== undefined &&
                  rating.probability !== undefined,
              )
              .map((rating) => ({
                category: rating.category,
                probability: rating.probability,
                blocked: rating.blocked,
              })) || [],
        }
      : undefined,
    usageMetadata: sdkResponse.usageMetadata,
    modelVersion: sdkResponse.modelVersion || modelName,
    responseId: sdkResponse.responseId || "unknown",
  } as Gemini.Types.GenerateContentResponse;
}

// Strip Gemini-incompatible JSON-schema constructs (non-string enums) from a
// function declaration schema field before handing it to the SDK. Returns the
// input untouched when absent.
function sanitizeFdSchema<T>(schema: T): T {
  if (schema === undefined || schema === null) return schema;
  return sanitizeGeminiToolSchema(schema) as T;
}

/**
 * Convert a Gemini REST-style GenerateContentRequest body into the SDK's
 * GenerateContentParameters shape. The SDK and REST shapes differ significantly:
 * - SDK expects contents as an array of Content objects
 * - SDK expects tools, systemInstruction, and generationConfig at top level
 * - SDK doesn't use a nested "config" object for these parameters
 *
 * Note: Gemini SDK and REST API have different schemas. See:
 * https://ai.google.dev/api/generate-content
 *
 * @public — exercised by gemini.test.ts to verify tool-schema sanitization on
 * the outbound path.
 */
export function restToSdkGenerateContentParams(
  body: Partial<Gemini.Types.GenerateContentRequest>,
  model: string,
  mergedTools?: Gemini.Types.Tool[] | undefined,
): GenerateContentParameters {
  // Build a partial params object and cast at the end. Use Partial<> to keep
  // strong typing while allowing incremental population.
  const params: Partial<GenerateContentParameters> = {
    model,
    contents: [],
    config: {} as GenerateContentConfig,
  };

  if (Array.isArray(body.contents)) {
    params.contents = body.contents as GenerateContentParameters["contents"];
  } else {
    params.contents = [] as GenerateContentParameters["contents"];
  }

  if (body.generationConfig) {
    // Copied: the SDK config gains tools and systemInstruction below, which
    // must not leak back into the request the interaction log records.
    params.config = {
      ...body.generationConfig,
    } as GenerateContentParameters["config"];
  } else {
    const generationConfig: Record<string, unknown> = {};
    const configKeys = [
      "temperature",
      "maxOutputTokens",
      "candidateCount",
      "topP",
      "topK",
      "stopSequences",
    ];
    for (const k of configKeys) {
      const val = (body as Record<string, unknown>)[k];
      if (val !== undefined) generationConfig[k] = val;
    }
    if (Object.keys(generationConfig).length > 0) {
      params.config = generationConfig as GenerateContentParameters["config"];
    }
  }
  if (params.config === undefined) {
    params.config = {} as GenerateContentConfig;
  }
  if (mergedTools && mergedTools.length > 0) {
    const sdkTools = mergedTools.map((t) => {
      const functionDeclarations = t.functionDeclarations?.map((fd) => {
        const mappedBehavior = fd.behavior
          ? (Behavior as Record<string, Behavior>)[fd.behavior]
          : undefined;
        return {
          name: fd.name,
          description: fd.description,
          behavior: mappedBehavior,
          parameters: sanitizeFdSchema(fd.parameters),
          parametersJsonSchema: sanitizeFdSchema(fd.parametersJsonSchema),
          response: sanitizeFdSchema(fd.response),
          responseJsonSchema: sanitizeFdSchema(fd.responseJsonSchema),
        };
      });

      return {
        ...t,
        functionDeclarations,
      } as unknown as Record<string, unknown>;
    });

    params.config.tools = sdkTools;
  }

  if (body.toolConfig) {
    params.config.toolConfig =
      body.toolConfig as GenerateContentConfig["toolConfig"];
  }

  if (body.systemInstruction) {
    params.config.systemInstruction = { ...body.systemInstruction };
  }

  if (body.cachedContent !== undefined) {
    params.config.cachedContent = body.cachedContent;
  }

  return params as GenerateContentParameters;
}

export const geminiAdapterFactory: LLMProvider<
  GeminiRequestWithModel,
  GeminiResponse,
  GeminiContents,
  GeminiStreamChunk,
  GeminiHeaders
> = {
  provider: "gemini",
  interactionType: "gemini:generateContent",

  createRequestAdapter(
    request: GeminiRequestWithModel,
  ): LLMRequestAdapter<GeminiRequestWithModel, GeminiContents> {
    return new GeminiRequestAdapter(request);
  },

  createResponseAdapter(
    response: GeminiResponse,
  ): LLMResponseAdapter<GeminiResponse> {
    return new GeminiResponseAdapter(response);
  },

  createStreamAdapter(
    request?: GeminiRequestWithModel,
  ): LLMStreamAdapter<GeminiStreamChunk, GeminiResponse> {
    return new GeminiStreamAdapter(request);
  },

  extractApiKey(headers: GeminiHeaders): string | undefined {
    const authorization = headers.authorization;
    if (authorization?.startsWith("Bearer ")) {
      // Keep OAuth distinct from an API key through virtual-key resolution.
      return `Bearer:${authorization.slice(7)}`;
    }
    return headers["x-goog-api-key"];
  },

  getBaseUrl(): string | undefined {
    return config.llm.gemini.baseUrl;
  },

  spanName: "generate_content",

  createClient(apiKey: string | undefined, options: CreateClientOptions) {
    const client = createGoogleGenAIClient(
      apiKey,
      "[GeminiProxyV2]",
      options.baseUrl,
      options.model,
      options.googleUserProject,
      options.defaultHeaders,
      options.vertexAiSettings,
    );

    const observed = options.agent
      ? metrics.llm.getObservableGenAI(client, options.agent, options.source)
      : client;
    const withSignal = (
      params: GenerateContentParameters,
    ): GenerateContentParameters => ({
      ...params,
      config: {
        ...params.config,
        abortSignal:
          options.abortSignal && params.config?.abortSignal
            ? AbortSignal.any([options.abortSignal, params.config.abortSignal])
            : (options.abortSignal ?? params.config?.abortSignal),
      },
    });
    const generateContent = observed.models.generateContent.bind(
      observed.models,
    );
    const generateContentStream = observed.models.generateContentStream.bind(
      observed.models,
    );
    observed.models.generateContent = (params) =>
      generateContent(withSignal(params));
    observed.models.generateContentStream = (params) =>
      generateContentStream(withSignal(params));
    return observed;
  },

  async execute(
    client: unknown,
    request: GeminiRequestWithModel,
  ): Promise<GeminiResponse> {
    const genAI = client as GoogleGenAI;
    const { providerRequest, toolNameCodec } =
      prepareGeminiProviderRequest(request);
    const model = providerRequest._model ?? "gemini-2.5-pro";

    // Normalize tools to array
    const tools = providerRequest.tools
      ? Array.isArray(providerRequest.tools)
        ? providerRequest.tools
        : [providerRequest.tools]
      : undefined;

    // Convert REST body to SDK params
    const sdkParams = restToSdkGenerateContentParams(
      { ...providerRequest, contents: providerRequest.contents || [] },
      model,
      tools,
    );

    const response = await genAI.models.generateContent(
      sdkParams as GenerateContentParameters,
    );

    // Convert SDK response to REST format
    return toolNameCodec.decodeResponse(
      sdkResponseToRestResponse(response, model),
    );
  },

  async executeStream(
    client: unknown,
    request: GeminiRequestWithModel,
  ): Promise<AsyncIterable<GeminiStreamChunk>> {
    const genAI = client as GoogleGenAI;
    const { providerRequest } = prepareGeminiProviderRequest(request);
    const model = providerRequest._model ?? "gemini-2.5-pro";

    // Normalize tools to array
    const tools = providerRequest.tools
      ? Array.isArray(providerRequest.tools)
        ? providerRequest.tools
        : [providerRequest.tools]
      : undefined;

    // Convert REST body to SDK params
    const sdkParams = restToSdkGenerateContentParams(
      { ...providerRequest, contents: providerRequest.contents || [] },
      model,
      tools,
    );

    const streamingResponse = await genAI.models.generateContentStream(
      sdkParams as GenerateContentParameters,
    );

    // Return async iterable that yields stream chunks
    return {
      [Symbol.asyncIterator]: async function* () {
        for await (const chunk of streamingResponse) {
          yield chunk;
        }
      },
    };
  },

  extractInternalCode(error: unknown): ArchestraInternalErrorCode | undefined {
    // Gemini returns INVALID_ARGUMENT for context overflow with phrasing
    // like "The input token count (X) exceeds the maximum number of tokens
    // allowed (Y)". The ErrorInfo details array does not carry a structured
    // reason for this case, so message sniffing is the only signal. The
    // SDK errors serialize the provider body into their message.
    const { status, message } = extractGeminiError(error);
    if (status !== "INVALID_ARGUMENT") return undefined;
    const msg = message.toLowerCase();
    if (
      msg.includes("input token count") ||
      msg.includes("exceeds the maximum number of tokens")
    ) {
      return ArchestraInternalErrorCode.ContextLengthExceeded;
    }
    return undefined;
  },

  extractErrorMessage(error: unknown): string {
    const { message, httpStatus } = extractGeminiError(error);
    if (
      httpStatus === 403 &&
      /^Lightning dunning decision is deny for project:/i.test(message)
    ) {
      // This project-level block can persist with an active billing account.
      // Do not claim that the API key is invalid or the balance is too low.
      return "Google denied access to the configured project (Lightning dunning). Ask your administrator to check project restrictions and billing in Google AI Studio or Google Cloud Console. Contact Google support if access remains blocked.";
    }

    return message;
  },
};

/**
 * The SDK puts the provider body in Error.message. An upstream proxy can add
 * another error envelope, including when it returns JSON as text. Unwrap only
 * error/message fields, with a fixed bound for malformed or cyclic payloads.
 * Keep ordinary text and unrecognized JSON unchanged.
 */
function extractGeminiError(error: unknown): {
  message: string;
  status?: string;
  httpStatus?: number;
} {
  let current = error;
  let message = "Internal server error";
  let status: string | undefined;
  let httpStatus: number | undefined;

  for (let depth = 0; depth < 16; depth++) {
    if (typeof current === "string") {
      message = current;
      try {
        const parsed: unknown = JSON.parse(current);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          break;
        }
        current = parsed;
        continue;
      } catch {
        break;
      }
    }
    if (!current || typeof current !== "object" || Array.isArray(current)) {
      break;
    }

    const candidateStatus: unknown = get(current, "status");
    if (typeof candidateStatus === "string") status = candidateStatus;
    const candidateHttpStatus: unknown =
      typeof candidateStatus === "number"
        ? candidateStatus
        : get(current, "code");
    if (typeof candidateHttpStatus === "number") {
      httpStatus = candidateHttpStatus;
    }
    const candidateMessage: unknown = get(current, "message");
    if (typeof candidateMessage === "string") message = candidateMessage;
    const nestedError: unknown = get(current, "error");
    if (
      (typeof nestedError === "string" && nestedError.length > 0) ||
      (nestedError &&
        typeof nestedError === "object" &&
        !Array.isArray(nestedError))
    ) {
      current = nestedError;
    } else if (typeof candidateMessage === "string") {
      current = candidateMessage;
    } else {
      break;
    }
  }

  return { message, status, httpStatus };
}

type GeminiProviderRequestContext = {
  providerRequest: GeminiRequestWithModel;
  toolNameCodec: GeminiToolNameCodec;
};

const geminiProviderRequestContexts = new WeakMap<
  GeminiRequestWithModel,
  GeminiProviderRequestContext
>();

function prepareGeminiProviderRequest(
  request: GeminiRequestWithModel,
): GeminiProviderRequestContext {
  const cached = geminiProviderRequestContexts.get(request);
  if (cached) return cached;

  const toolNameCodec = new GeminiToolNameCodec(request);
  const providerRequest = toolNameCodec.encodeRequest(request);
  const context = { providerRequest, toolNameCodec };
  geminiProviderRequestContexts.set(request, context);
  geminiProviderRequestContexts.set(providerRequest, context);
  return context;
}

/** Rewritten arguments arrive as the JSON string the model emitted; this wire
 * shape carries them as an object. A repaired call always parses (the planner
 * refuses to rewrite otherwise), so the fallback is defensive only. */
function parseArgs(argumentsJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argumentsJson);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}
