import { randomUUID } from "node:crypto";
import { bedrockOpenAiReasoningDialect } from "@archestra/shared/bedrock-models";
import { ApiError } from "@archestra/shared/types";
import type { ConverseStreamOutput } from "@aws-sdk/client-bedrock-runtime";
import type { Bedrock, OpenAi, StreamAccumulatorState } from "@/types";
import { assertModelRouterCacheControls } from "../model-router-cache-controls";
import type { OpenAiStreamUsage } from "./openai-sse-chunk";
import {
  parseJsonObject,
  REASONING_EFFORT_THINKING_BUDGET_TOKENS,
} from "./openai-translator-utils";

type OpenAiRequest = OpenAi.Types.ChatCompletionsRequest;
type OpenAiResponse = OpenAi.Types.ChatCompletionsResponse;
type BedrockRequest = Bedrock.Types.ConverseRequest;
type BedrockResponse = Bedrock.Types.ConverseResponse;
type BedrockMessage = Bedrock.Types.Message;
type BedrockContentBlock = Bedrock.Types.ContentBlock;
type BedrockStreamEvent = ConverseStreamOutput;

/**
 * Context carried from the route to the adapter wrappers.
 * Captures OpenAI-specific envelope fields so response/stream translation
 * can reproduce the exact wire shape OpenAI clients expect.
 */
export interface OpenaiContext {
  chatcmplId: string;
  createdUnix: number;
  requestedModel: string;
  includeUsageInStream: boolean;
}

export interface OpenaiToConverseResult {
  converseBody: BedrockRequest;
  openaiContext: OpenaiContext;
}

// oxlint-disable-next-line typescript/no-explicit-any -- translator touches fields Zod schemas don't yet describe
type Loose = any;

/**
 * Translate an OpenAI ChatCompletions request to a Bedrock Converse request body.
 * This is the ONE inbound translation point. After this function runs, the
 * entire LLM-proxy pipeline sees Converse shapes.
 */
export function openaiToConverse(req: OpenAiRequest): OpenaiToConverseResult {
  assertModelRouterCacheControls("bedrock", req);
  const loose = req as Loose;
  const system: NonNullable<BedrockRequest["system"]> = [];
  const messages: BedrockMessage[] = [];
  let omittedOpeningUser = false;
  let assistantHasToolUse = false;

  for (const m of req.messages ?? []) {
    const role = (m as Loose).role as string;
    if (role === "system" || role === "developer") {
      const blocks = textContentToBedrock((m as Loose).content);
      appendCacheMarker(blocks, (m as Loose).cache_control);
      appendBlocks(
        system,
        system.length ? blocks : fromFirstContentBlock(blocks),
      );
      continue;
    }

    if (role === "user") {
      const content = ensureBedrockUserContentHasText(
        userContentToBedrock((m as Loose).content),
      );
      appendCacheMarker(content, (m as Loose).cache_control);
      const previous = messages.at(-1);
      if (previous?.role === "user" && !("toolResult" in previous.content[0])) {
        appendBlocks(previous.content, content);
        continue;
      }
      const turn = fromFirstContentBlock(content);
      if (previous?.role === "user") {
        // Leading checkpoints still mark the prefix ending at the tool result.
        appendBlocks(
          previous.content,
          content.slice(0, content.length - turn.length),
        );
        if (turn.length) {
          // Some Converse models reject ordinary content in a tool-result turn.
          messages.push({
            role: "assistant",
            content: [{ text: "Acknowledged." }],
          });
        }
      }
      if (turn.length) messages.push({ role: "user", content: turn });
      else if (!previous) omittedOpeningUser = true;
      continue;
    }

    if (role === "assistant") {
      const content = textContentToBedrock((m as Loose).content);
      for (const tc of ((m as Loose).tool_calls ?? []) as Loose[]) {
        if (tc?.type === "function" && tc.function) {
          content.push({
            toolUse: {
              toolUseId: String(tc.id ?? ""),
              name: String(tc.function.name ?? ""),
              input: parseJsonObject(tc.function.arguments),
            },
          });
        }
      }
      appendCacheMarker(content, (m as Loose).cache_control);
      const previous = messages.at(-1);
      if (previous?.role === "assistant") {
        // Parallel Responses calls belong to one assistant turn. Ordinary text
        // cannot follow toolUse until the matching results have been supplied.
        if (assistantHasToolUse && content.some((block) => "text" in block)) {
          throw new ApiError(
            400,
            "A Bedrock assistant tool call must be followed by its tool result",
          );
        }
        appendBlocks(previous.content, content);
      } else {
        const turn = fromFirstContentBlock(content);
        if (!turn.length) continue;
        if (!previous && omittedOpeningUser) {
          messages.push({
            role: "user",
            content: [{ text: "[Empty user message]" }],
          });
        }
        messages.push({ role: "assistant", content: turn });
        assistantHasToolUse = false;
      }
      assistantHasToolUse ||= content.some((block) => "toolUse" in block);
      continue;
    }

    if (role === "tool") {
      const block = {
        toolResult: {
          toolUseId: String((m as Loose).tool_call_id ?? ""),
          content: toolResultContent((m as Loose).content),
        },
      };
      const blocks: BedrockContentBlock[] = [block];
      // Tool result markers belong after the enclosing toolResult union block.
      if (Array.isArray((m as Loose).content)) {
        for (const part of (m as Loose).content)
          appendCacheMarker(blocks, part?.cache_control);
      }
      appendCacheMarker(blocks, (m as Loose).cache_control);
      const prev = messages[messages.length - 1];
      if (prev && prev.role === "user") {
        if (!("toolResult" in prev.content[0])) {
          throw new ApiError(
            400,
            "A Bedrock tool result must follow an assistant tool call",
          );
        }
        appendBlocks(prev.content, blocks);
      } else {
        messages.push({
          role: "user",
          content: blocks,
        });
      }
    }
  }

  const inferenceConfig = buildInferenceConfig(loose);
  const toolConfig = buildToolConfig(loose);
  const reasoning = buildReasoning(req);
  const outputConfig = buildOutputConfig(req);

  const converseBody: BedrockRequest = {
    modelId: req.model,
    messages,
    _isStreaming: Boolean(loose.stream),
  };
  if (system.length > 0) converseBody.system = system;
  if (inferenceConfig) converseBody.inferenceConfig = inferenceConfig;
  if (reasoning?.maxTokens !== undefined) {
    converseBody.inferenceConfig = {
      ...converseBody.inferenceConfig,
      maxTokens: reasoning.maxTokens,
    };
  }
  if (toolConfig) converseBody.toolConfig = toolConfig;
  if (reasoning) {
    converseBody.additionalModelRequestFields = reasoning.fields;
  }
  if (outputConfig) converseBody.outputConfig = outputConfig;

  const openaiContext: OpenaiContext = {
    chatcmplId: newChatcmplId(),
    createdUnix: Math.floor(Date.now() / 1000),
    requestedModel: req.model,
    includeUsageInStream: loose.stream_options?.include_usage === true,
  };

  return { converseBody, openaiContext };
}

/**
 * Translate a Bedrock Converse response to an OpenAI chat.completion response.
 * The ONE outbound translation point for non-streaming requests.
 */
export function converseResponseToOpenai(
  resp: BedrockResponse,
  ctx: OpenaiContext,
): OpenAiResponse {
  const blocks = resp.output?.message?.content ?? [];
  let text = "";
  let reasoning = "";
  const toolCalls: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }> = [];

  for (const b of blocks as Loose[]) {
    if (b && typeof b === "object" && typeof b.text === "string") {
      text += b.text;
    } else if (typeof b?.reasoningContent?.reasoningText?.text === "string") {
      reasoning += b.reasoningContent.reasoningText.text;
    } else if (b?.toolUse) {
      toolCalls.push({
        id: String(b.toolUse.toolUseId ?? ""),
        type: "function",
        function: {
          name: String(b.toolUse.name ?? ""),
          arguments: JSON.stringify(b.toolUse.input ?? {}),
        },
      });
    }
  }

  const finishReason = mapStopReason(resp.stopReason);
  const usage = converseUsageToOpenai({
    uncachedInputTokens: resp.usage?.inputTokens ?? 0,
    outputTokens: resp.usage?.outputTokens ?? 0,
    cacheReadTokens: resp.usage?.cacheReadInputTokens ?? 0,
    cacheWriteTokens: resp.usage?.cacheWriteInputTokens ?? 0,
    cacheWrite1hTokens: (resp.usage?.cacheDetails ?? [])
      .filter((d) => d.ttl === "1h")
      .reduce((sum, d) => sum + (d.inputTokens ?? 0), 0),
  });

  return {
    id: ctx.chatcmplId,
    object: "chat.completion",
    created: ctx.createdUnix,
    model: ctx.requestedModel,
    choices: [
      {
        index: 0,
        logprobs: null,
        finish_reason: finishReason,
        message: {
          role: "assistant",
          content: text || null,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
      },
    ],
    usage,
  } as OpenAiResponse;
}

/**
 * Map Bedrock Converse token counts onto the OpenAI usage fields.
 *
 * Converse reports `inputTokens` as the prompt tokens that MISSED the cache —
 * `cacheReadInputTokens` and `cacheWriteInputTokens` are counted alongside it,
 * not inside it (which is why `totalTokens` exceeds inputTokens + outputTokens
 * on a cached turn). OpenAI's `prompt_tokens` is the gross prompt count, with
 * cache hits repeated as a subset in `prompt_tokens_details.cached_tokens`, so
 * forwarding `inputTokens` straight across drops the cached prefix: a Claude
 * turn on Bedrock that reads 90k tokens back from the cache reports a prompt of
 * only the few tokens that missed.
 *
 * Takes already-extracted counts because the three call sites read them from
 * three different shapes (`ConverseResponse.usage`, the stream's metadata
 * event, and the accumulator's `UsageView`) that agree on the semantics but not
 * on the field names.
 */
function converseUsageToOpenai(params: {
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens?: number;
}): OpenAiStreamUsage {
  const promptTokens =
    params.uncachedInputTokens +
    params.cacheReadTokens +
    params.cacheWriteTokens;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: params.outputTokens,
    total_tokens: promptTokens + params.outputTokens,
    // Omitted rather than zeroed when nothing was cached, so the field's
    // presence still means "this provider reported cache hits".
    ...(params.cacheReadTokens > 0 || params.cacheWriteTokens > 0
      ? {
          prompt_tokens_details: {
            cached_tokens: params.cacheReadTokens,
            ...(params.cacheWriteTokens > 0
              ? { cache_write_tokens: params.cacheWriteTokens }
              : {}),
            ...(params.cacheWrite1hTokens
              ? { cache_write_1h_tokens: params.cacheWrite1hTokens }
              : {}),
          },
        }
      : {}),
  };
}

/** Map a Bedrock stopReason to the OpenAI finish_reason string. */
export function mapStopReason(
  stopReason: string | undefined,
): OpenAi.Types.FinishReason {
  switch (stopReason) {
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    case "guardrail_intervened":
    case "content_filtered":
      return "content_filter";
    default:
      return "stop";
  }
}

// =============================================================================
// Streaming SSE encoder
// =============================================================================

/**
 * Converts Bedrock Converse stream events to OpenAI Chat Completions SSE bytes.
 * Stateful: holds back the finish_reason chunk until formatEnd / formatCompleteText
 * so it's never emitted before late-stage refusal content. See plan, "finish-reason
 * hold-back".
 *
 * Usage is held back too. Converse reports it in the `metadata` event after
 * `messageStop`, while the turn's tool calls and finish reason are still held
 * for the proxy's policy check; OpenAI streams it as the last chunk before
 * `[DONE]`, after the finish reason, and only when the client asked for it
 * with `stream_options.include_usage`.
 */
export interface ConverseToOpenaiSseEncoder {
  encodeBedrockEvent(event: BedrockStreamEvent): Uint8Array | null;
  formatEnd(): Uint8Array;
  formatTextDelta(text: string): Uint8Array;
  formatCompleteText(text: string): Uint8Array[];
  /**
   * The turn's tool calls as one complete OpenAI tool_calls delta chunk, for
   * the proxy's dispatch-mode repair (see `planDispatchModeToolCallRewrites`).
   * The finish reason stays held for formatEnd, as for a live tool call.
   */
  formatToolCalls(toolCalls: StreamAccumulatorState["toolCalls"]): Uint8Array[];
  buildFinalResponseFromState(state: StreamAccumulatorState): OpenAiResponse;
}

const ENCODER = new TextEncoder();

export function createConverseToOpenaiSseEncoder(
  ctx: OpenaiContext,
): ConverseToOpenaiSseEncoder {
  // Maps Bedrock contentBlockIndex → the position of the matching tool call
  // in the OpenAI tool_calls[] stream. OpenAI uses a dense 0..N-1 index that
  // only counts tool-use blocks; Bedrock's contentBlockIndex is dense across
  // all blocks (text + tool_use). We need to translate.
  const toolIndexByBlock = new Map<number, number>();
  // Tool blocks that streamed any argument text. Bedrock streams a call with
  // no input as one empty `input` delta, where OpenAI streams `{}`.
  const toolBlocksWithInput = new Set<number>();
  let nextToolIndex = 0;
  let pendingFinishReason: OpenAi.Types.FinishReason | null = null;
  let pendingUsage: OpenAiStreamUsage | null = null;
  let rolePrepended = false;

  function envelope(delta: Loose, finishReason: Loose = null): Loose {
    return {
      id: ctx.chatcmplId,
      object: "chat.completion.chunk",
      created: ctx.createdUnix,
      model: ctx.requestedModel,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    };
  }

  function sse(obj: Loose): Uint8Array {
    return ENCODER.encode(`data: ${JSON.stringify(obj)}\n\n`);
  }

  function concat(parts: Uint8Array[]): Uint8Array {
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.length;
    }
    return out;
  }

  function encodeBedrockEvent(event: BedrockStreamEvent): Uint8Array | null {
    const e = event as Loose;

    if (e.messageStart) {
      rolePrepended = true;
      return sse(envelope({ role: "assistant" }));
    }

    if (e.contentBlockStart) {
      const start = e.contentBlockStart.start;
      if (start?.toolUse) {
        const idx = nextToolIndex++;
        toolIndexByBlock.set(e.contentBlockStart.contentBlockIndex, idx);
        return sse(
          envelope({
            tool_calls: [
              {
                index: idx,
                id: String(start.toolUse.toolUseId ?? ""),
                type: "function",
                function: {
                  name: String(start.toolUse.name ?? ""),
                  arguments: "",
                },
              },
            ],
          }),
        );
      }
      return null;
    }

    if (e.contentBlockDelta) {
      const delta = e.contentBlockDelta.delta;
      if (typeof delta?.text === "string") {
        return sse(envelope({ content: delta.text }));
      }
      if (typeof delta?.reasoningContent?.text === "string") {
        return sse(
          envelope({ reasoning_content: delta.reasoningContent.text }),
        );
      }
      if (delta?.toolUse && typeof delta.toolUse.input === "string") {
        const blockIdx = e.contentBlockDelta.contentBlockIndex;
        const toolIdx =
          toolIndexByBlock.get(blockIdx) ?? Math.max(0, nextToolIndex - 1);
        if (delta.toolUse.input === "") return null;
        toolBlocksWithInput.add(blockIdx);
        return sse(
          envelope({
            tool_calls: [
              {
                index: toolIdx,
                function: { arguments: delta.toolUse.input },
              },
            ],
          }),
        );
      }
      return null;
    }

    if (e.contentBlockStop) {
      const blockIdx = e.contentBlockStop.contentBlockIndex;
      const toolIdx = toolIndexByBlock.get(blockIdx);
      if (toolIdx === undefined || toolBlocksWithInput.has(blockIdx)) {
        return null;
      }
      return sse(
        envelope({
          tool_calls: [{ index: toolIdx, function: { arguments: "{}" } }],
        }),
      );
    }

    if (e.messageStop) {
      pendingFinishReason = mapStopReason(e.messageStop.stopReason);
      return null;
    }

    if (e.metadata?.usage && ctx.includeUsageInStream) {
      // Held for formatEnd: see the hold-back note on the interface.
      const u = e.metadata.usage;
      pendingUsage = converseUsageToOpenai({
        uncachedInputTokens: Number(u.inputTokens ?? 0),
        outputTokens: Number(u.outputTokens ?? 0),
        cacheReadTokens: Number(u.cacheReadInputTokens ?? 0),
        cacheWriteTokens: Number(u.cacheWriteInputTokens ?? 0),
        cacheWrite1hTokens: (u.cacheDetails ?? [])
          .filter((d: Loose) => d.ttl === "1h")
          .reduce((sum: number, d: Loose) => sum + (d.inputTokens ?? 0), 0),
      });
    }

    return null;
  }

  function formatEnd(): Uint8Array {
    const parts: Uint8Array[] = [];
    if (pendingFinishReason !== null) {
      parts.push(sse(envelope({}, pendingFinishReason)));
      pendingFinishReason = null;
    }
    if (pendingUsage !== null) {
      parts.push(
        sse({
          id: ctx.chatcmplId,
          object: "chat.completion.chunk",
          created: ctx.createdUnix,
          model: ctx.requestedModel,
          choices: [],
          usage: pendingUsage,
        }),
      );
      pendingUsage = null;
    }
    parts.push(ENCODER.encode("data: [DONE]\n\n"));
    return concat(parts);
  }

  function formatTextDelta(text: string): Uint8Array {
    const parts: Uint8Array[] = [];
    if (!rolePrepended) {
      parts.push(sse(envelope({ role: "assistant" })));
      rolePrepended = true;
    }
    parts.push(sse(envelope({ content: text })));
    return concat(parts);
  }

  function formatCompleteText(text: string): Uint8Array[] {
    // A self-contained "refusal" response. Always use finish_reason:"stop",
    // discarding any pending reason from a prior messageStop.
    pendingFinishReason = null;
    rolePrepended = true;
    return [
      sse(envelope({ role: "assistant" })),
      sse(envelope({ content: text })),
      sse(envelope({}, "stop")),
    ];
  }

  function formatToolCalls(
    toolCalls: StreamAccumulatorState["toolCalls"],
  ): Uint8Array[] {
    const parts: Uint8Array[] = [];
    if (!rolePrepended) {
      parts.push(sse(envelope({ role: "assistant" })));
      rolePrepended = true;
    }
    parts.push(
      sse(
        envelope({
          tool_calls: toolCalls.map((toolCall, index) => ({
            index,
            id: toolCall.id,
            type: "function",
            function: { name: toolCall.name, arguments: toolCall.arguments },
          })),
        }),
      ),
    );
    return parts;
  }

  function buildFinalResponseFromState(
    state: StreamAccumulatorState,
  ): OpenAiResponse {
    const toolCalls = state.toolCalls.map((tc) => ({
      id: tc.id,
      type: "function" as const,
      function: { name: tc.name, arguments: tc.arguments },
    }));
    const usage = converseUsageToOpenai({
      uncachedInputTokens: state.usage?.inputTokens ?? 0,
      outputTokens: state.usage?.outputTokens ?? 0,
      cacheReadTokens: state.usage?.cacheReadTokens ?? 0,
      cacheWriteTokens: state.usage?.cacheWriteTokens ?? 0,
      cacheWrite1hTokens: state.usage?.cacheWrite1hTokens,
    });
    return {
      id: ctx.chatcmplId,
      object: "chat.completion",
      created: ctx.createdUnix,
      model: ctx.requestedModel,
      choices: [
        {
          index: 0,
          logprobs: null,
          finish_reason: mapStopReason(state.stopReason ?? undefined),
          message: {
            role: "assistant",
            content: state.text || null,
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
        },
      ],
      usage,
    } as OpenAiResponse;
  }

  return {
    encodeBedrockEvent,
    formatEnd,
    formatTextDelta,
    formatCompleteText,
    formatToolCalls,
    buildFinalResponseFromState,
  };
}

/** Generate a fresh OpenAI-style chat completion id. */
export function newChatcmplId(): string {
  return `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

// =============================================================================
// internal helpers
// =============================================================================

function textContentToBedrock(content: unknown): BedrockContentBlock[] {
  if (content == null) return [];
  if (typeof content === "string")
    return content.trim() ? [{ text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks: BedrockContentBlock[] = [];
  for (const part of content as Loose[]) {
    if (part?.type !== "text" && part?.type !== "refusal") {
      if (part?.cache_control !== undefined)
        throw new ApiError(
          400,
          "Unsupported Bedrock content part with cache_control",
        );
      continue;
    }
    const text = String(part.text ?? part.refusal ?? "");
    if (text.trim()) blocks.push({ text });
    appendCacheMarker(blocks, part?.cache_control);
  }
  return blocks;
}

function appendBlocks<T>(target: T[], blocks: T[]): void {
  for (const block of blocks) target.push(block);
}

// A new Converse turn cannot start with a checkpoint. For a continuation of
// an existing turn, the preceding blocks already provide the cacheable prefix.
function fromFirstContentBlock(
  blocks: BedrockContentBlock[],
): BedrockContentBlock[] {
  const first = blocks.findIndex((block) => !("cachePoint" in block));
  if (first < 0) return [];
  return first === 0 ? blocks : blocks.slice(first);
}

function appendCacheMarker(blocks: BedrockContentBlock[], marker: Loose): void {
  const point = cachePoint(marker);
  if (point) blocks.push(point);
}

function cachePoint(
  marker: Loose,
): { cachePoint: { type: "default"; ttl?: string } } | undefined {
  if (marker === undefined) return;
  if (
    !marker ||
    marker.type !== "ephemeral" ||
    (marker.ttl !== undefined && typeof marker.ttl !== "string")
  )
    throw new ApiError(
      400,
      "Bedrock cache_control requires type ephemeral and an optional string ttl",
    );
  // Model support, TTLs, checkpoint limits and ordering are validated by AWS.
  return {
    cachePoint: {
      type: "default",
      ...(marker.ttl !== undefined ? { ttl: marker.ttl } : {}),
    },
  };
}

// MIMEs whose text content Bedrock's document block can represent as txt.
const BEDROCK_NORMALIZE_TO_TEXT_PLAIN = new Set([
  "application/json",
  "application/csv",
]);

// Bedrock-supported document MIME → Converse document format.
// Kept in sync with the AI SDK's own BEDROCK_DOCUMENT_MIME_TYPES so the proxy
// accepts the same set the SDK can relay downstream.
const BEDROCK_DOCUMENT_FORMATS: Record<string, string> = {
  "application/pdf": "pdf",
  "text/csv": "csv",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "text/html": "html",
  "text/plain": "txt",
  "text/markdown": "md",
};

function userContentToBedrock(content: unknown): BedrockContentBlock[] {
  if (typeof content === "string") {
    return content.trim() ? [{ text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const out: BedrockContentBlock[] = [];
  for (const part of content as Loose[]) {
    if (part?.type === "text") {
      const text = String(part.text ?? "");
      if (text.trim()) out.push({ text });
    } else if (part?.type === "image_url") {
      const url = String(part.image_url?.url ?? "");
      const block = imageUrlToBlock(url);
      out.push(block as BedrockContentBlock);
    } else if (part?.type === "file") {
      const file = part.file;
      out.push(fileDataToBlock(file) as BedrockContentBlock);
    } else {
      if (part?.cache_control !== undefined)
        throw new ApiError(
          400,
          "Unsupported Bedrock content part with cache_control",
        );
      continue;
    }
    appendCacheMarker(out, part.cache_control);
  }
  return out;
}

// Bedrock rejects user messages that contain a document block but no text block.
// Prepend a placeholder so document-only OpenAI messages are accepted.
function ensureBedrockUserContentHasText(
  content: BedrockContentBlock[],
): BedrockContentBlock[] {
  const hasText = content.some((b) => "text" in b && b.text.trim().length > 0);
  const hasDocument = content.some((b) => "document" in b);
  if (hasDocument && !hasText) {
    return [
      { text: "Please review the attached document." } as BedrockContentBlock,
      ...content,
    ];
  }
  return content;
}

function fileDataToBlock(file: Loose): unknown {
  if (
    !file ||
    file.file_id ||
    file.file_url ||
    typeof file.file_data !== "string"
  )
    throw new ApiError(
      400,
      "Bedrock files require inline base64 file_data; file IDs and URLs cannot be resolved",
    );
  if (file.file_data.startsWith("data:"))
    return imageUrlToBlock(file.file_data);
  const extension =
    typeof file.filename === "string"
      ? file.filename.split(".").at(-1)?.toLowerCase()
      : undefined;
  const mime =
    extension === "json"
      ? "application/json"
      : Object.entries(BEDROCK_DOCUMENT_FORMATS).find(
          ([, format]) => format === extension,
        )?.[0];
  if (!mime || !/^[A-Za-z0-9+/]+={0,2}$/.test(file.file_data))
    throw new ApiError(
      400,
      "Bedrock file_data must be a base64 data URL or base64 bytes with a supported filename extension",
    );
  return imageUrlToBlock(`data:${mime};base64,${file.file_data}`);
}

// Routes an image_url data URL to the correct Bedrock content block.
// Inline data only: external URLs and unresolved files must never disappear.
function imageUrlToBlock(url: string): unknown {
  const m = /^data:([^;]+);base64,(.+)$/i.exec(url);
  if (!m)
    throw new ApiError(
      400,
      "Bedrock image and file inputs require a base64 data URL with a supported MIME type",
    );

  const rawMime = m[1].toLowerCase();
  const bytes = m[2];

  const imageFormats: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpeg",
    "image/jpg": "jpeg",
    "image/gif": "gif",
    "image/webp": "webp",
  };
  if (imageFormats[rawMime]) {
    return { image: { format: imageFormats[rawMime], source: { bytes } } };
  }

  const effectiveMime = BEDROCK_NORMALIZE_TO_TEXT_PLAIN.has(rawMime)
    ? "text/plain"
    : rawMime;
  const docFormat = BEDROCK_DOCUMENT_FORMATS[effectiveMime];
  if (docFormat) {
    return {
      document: { format: docFormat, name: "document", source: { bytes } },
    };
  }

  throw new ApiError(400, "Unsupported Bedrock image or document MIME type");
}

function toolResultContent(content: unknown): Loose[] {
  if (typeof content === "string") return [{ text: content }];
  if (!Array.isArray(content)) return [{ text: "" }];
  const out: Loose[] = [];
  for (const [index, part] of content.entries()) {
    if (part?.cache_control !== undefined && index !== content.length - 1)
      throw new ApiError(
        400,
        "A Bedrock tool-result cache marker must follow the complete tool result",
      );
    if (part?.type === "text") out.push({ text: String(part.text ?? "") });
    else if (part?.type === "image_url")
      out.push(imageUrlToBlock(String(part.image_url?.url ?? "")));
    else if (part?.type === "file") out.push(fileDataToBlock(part.file));
    else if (
      part?.type === "json" &&
      part.json &&
      typeof part.json === "object"
    )
      out.push({ json: part.json });
    else if (part?.cache_control !== undefined)
      throw new ApiError(
        400,
        "Unsupported Bedrock tool-result content part with cache_control",
      );
  }
  return out.length > 0 ? out : [{ text: "" }];
}

function buildInferenceConfig(loose: Loose): BedrockRequest["inferenceConfig"] {
  const cfg: NonNullable<BedrockRequest["inferenceConfig"]> = {};
  if (typeof loose.temperature === "number")
    cfg.temperature = loose.temperature;
  if (typeof loose.top_p === "number") cfg.topP = loose.top_p;
  // Newer clients send max_completion_tokens and omit max_tokens. Same
  // precedence as the Gemini translator: the completion cap wins.
  const maxTokens = loose.max_completion_tokens ?? loose.max_tokens;
  if (typeof maxTokens === "number") cfg.maxTokens = maxTokens;
  if (typeof loose.stop === "string") cfg.stopSequences = [loose.stop];
  else if (Array.isArray(loose.stop))
    cfg.stopSequences = loose.stop.map(String);
  return Object.keys(cfg).length > 0 ? cfg : undefined;
}

function buildToolConfig(
  loose: Loose,
): BedrockRequest["toolConfig"] | undefined {
  const toolChoice = loose.tool_choice;
  if (toolChoice === "none") return undefined;

  const tools = Array.isArray(loose.tools) ? loose.tools : [];
  if (tools.length === 0 && toolChoice == null) return undefined;

  const mapped = tools.flatMap((t: Loose) => {
    const outer = cachePoint(t?.cache_control);
    const inner = cachePoint(t?.function?.cache_control);
    if (outer && inner && outer.cachePoint.ttl !== inner.cachePoint.ttl)
      throw new ApiError(400, "Conflicting Bedrock tool cache_control markers");
    const point = outer ?? inner;
    if (t?.type !== "function" || !t.function?.name) {
      if (point)
        throw new ApiError(400, "Unsupported Bedrock tool with cache_control");
      return [];
    }
    return [
      {
        toolSpec: {
          name: String(t.function.name),
          ...(t.function.description
            ? { description: String(t.function.description) }
            : {}),
          inputSchema: {
            json: (t.function.parameters ?? {
              type: "object",
              properties: {},
            }) as Record<string, unknown>,
          },
        },
      },
      ...(point ? [point] : []),
    ];
  });

  const cfg: NonNullable<BedrockRequest["toolConfig"]> = { tools: mapped };

  if (toolChoice === "auto") cfg.toolChoice = { auto: {} };
  else if (toolChoice === "required") cfg.toolChoice = { any: {} };
  else if (
    toolChoice &&
    typeof toolChoice === "object" &&
    toolChoice.type === "function" &&
    toolChoice.function?.name
  ) {
    cfg.toolChoice = { tool: { name: String(toolChoice.function.name) } };
  }

  return cfg;
}

/**
 * Converse enforces a JSON Schema but has no JSON mode. A `json_schema` format
 * becomes the native constraint; `json_object` is sent without one, so the
 * prompt alone asks for JSON.
 */
function buildOutputConfig(req: OpenAiRequest): BedrockRequest["outputConfig"] {
  const format = req.response_format;
  if (format?.type !== "json_schema" || !format.json_schema.schema) {
    return undefined;
  }
  const { name, description, schema } = format.json_schema;
  return {
    textFormat: {
      type: "json_schema",
      structure: {
        jsonSchema: {
          schema: JSON.stringify(schema),
          name,
          ...(description ? { description } : {}),
        },
      },
    },
  };
}

/**
 * The Converse reasoning fields for a caller's `reasoning_effort`, in the
 * model family's own dialect (see {@link bedrockConverseReasoning}). An effort
 * the model has no documented Converse field for, a level it does not take, or
 * one the rest of the request rules out is refused rather than dropped.
 */
function buildReasoning(
  req: OpenAiRequest,
): { fields: Record<string, unknown>; maxTokens?: number } | undefined {
  const effort = req.reasoning_effort;
  if (effort == null) return undefined;
  const reasoning = bedrockConverseReasoning({
    modelId: req.model,
    effort,
    temperatureSet: req.temperature != null,
    topPSet: (req as Loose).top_p != null,
    outputCap: req.max_completion_tokens ?? req.max_tokens ?? undefined,
    forcesToolUse: forcesToolUse((req as Loose).tool_choice),
    continuesToolUseTurn: continuesToolUseTurn(req.messages),
  });
  if (reasoning && "refusal" in reasoning) {
    throw new ApiError(400, reasoning.refusal);
  }
  return reasoning;
}

/**
 * What a Bedrock reasoning effort depends on, read from whichever wire the
 * request arrived on (OpenAI here, Converse for a model's default effort).
 */
export interface BedrockReasoningRequest {
  modelId: string;
  effort: NonNullable<OpenAiRequest["reasoning_effort"]>;
  temperatureSet: boolean;
  topPSet: boolean;
  /** The output cap, which counts reasoning tokens. */
  outputCap: number | undefined;
  forcesToolUse: boolean;
  /** True when the request returns tool results to the turn that called them. */
  continuesToolUseTurn: boolean;
}

/**
 * The Converse `additionalModelRequestFields` for a reasoning effort, in the
 * model family's own dialect (see `bedrockOpenAiReasoningDialect`), and the
 * output cap the dialect needs when it needs one. Undefined when the effort
 * sends nothing (`none`, or a Claude budget-thinking continuation); a
 * `refusal` when the model or the rest of the request cannot take it. The
 * OpenAI translation answers a refusal with a 400; a model's default effort
 * is skipped instead.
 */
export function bedrockConverseReasoning(
  req: BedrockReasoningRequest,
):
  | { fields: Record<string, unknown>; maxTokens?: number }
  | { refusal: string }
  | undefined {
  const { effort } = req;
  if (effort === "none") return undefined;
  const dialect = bedrockOpenAiReasoningDialect(req.modelId);
  if (!dialect) {
    return {
      refusal: `reasoning_effort is not supported for Bedrock model "${req.modelId}": AWS documents no Converse reasoning setting for it. Remove reasoning_effort, or use the native Converse endpoint for model-specific reasoning parameters.`,
    };
  }
  if (!dialect.efforts.includes(effort)) {
    return {
      refusal: `reasoning_effort for Bedrock model "${req.modelId}" must be ${formatAlternatives(dialect.efforts)}.`,
    };
  }
  switch (dialect.kind) {
    case "nova":
      return novaReasoning(req);
    case "claude-adaptive":
      // `display: "summarized"` returns readable reasoning; Claude 5 and later
      // otherwise default to an empty thinking text.
      return {
        fields: {
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort },
        },
      };
    case "claude-budget":
      return claudeBudgetReasoning(req, effort as BudgetEffort);
    case "reasoning-effort":
      return { fields: { reasoning_effort: effort } };
  }
}

function novaReasoning(req: BedrockReasoningRequest) {
  if (req.effort === "high") {
    const incompatible = [
      req.outputCap !== undefined ? "max_completion_tokens/max_tokens" : null,
      req.temperatureSet ? "temperature" : null,
      req.topPSet ? "top_p" : null,
    ].filter(Boolean);
    if (incompatible.length > 0) {
      return {
        refusal: `Nova high reasoning requires ${incompatible.join(", ")} to be unset. Remove these parameters or choose low/medium reasoning_effort.`,
      };
    }
  }
  return {
    fields: {
      reasoningConfig: { type: "enabled", maxReasoningEffort: req.effort },
    },
  };
}

type BudgetEffort = "low" | "medium" | "high";

/** Claude's minimum `budget_tokens`. */
const CLAUDE_MIN_THINKING_BUDGET = 1024;

/**
 * Room for the answer on top of the thinking budget when the caller sets no
 * output cap: Claude requires `budget_tokens` below `max_tokens`. The same
 * default the Anthropic translation uses for a request without a cap.
 */
const CLAUDE_THINKING_ANSWER_TOKENS = 8192;

/**
 * Claude models before 4.6 think only against a token budget
 * (`thinking: {type: "enabled", budget_tokens}`).
 *
 * A tool-use loop is one assistant turn, and thinking cannot be switched on
 * partway through it: with a budget, the turn being continued must start with
 * the signed thinking block the model produced, which the OpenAI wire has no
 * field to carry back. Anthropic answers such a request with thinking turned
 * off, so the translation sends none for it: the effort applies to the request
 * that opens each turn.
 * https://platform.claude.com/docs/en/build-with-claude/thinking#thinking-with-tool-use
 */
function claudeBudgetReasoning(
  req: BedrockReasoningRequest,
  effort: BudgetEffort,
) {
  if (req.continuesToolUseTurn) return undefined;
  const incompatible = [
    req.temperatureSet ? "temperature" : null,
    req.topPSet ? "top_p" : null,
    req.forcesToolUse ? "a forced tool_choice" : null,
  ].filter(Boolean);
  if (incompatible.length > 0) {
    return {
      refusal: `Claude extended thinking cannot be combined with ${incompatible.join(", ")}. Remove these parameters or omit reasoning_effort.`,
    };
  }
  const budget = REASONING_EFFORT_THINKING_BUDGET_TOKENS[effort];
  const cap = req.outputCap;
  if (cap === undefined) {
    return {
      fields: { thinking: { type: "enabled", budget_tokens: budget } },
      maxTokens: budget + CLAUDE_THINKING_ANSWER_TOKENS,
    };
  }
  // The cap counts reasoning tokens too, so the budget fits under it.
  const fitted = Math.min(budget, cap - 1);
  if (fitted < CLAUDE_MIN_THINKING_BUDGET) {
    return {
      refusal: `Claude extended thinking needs max_completion_tokens above ${CLAUDE_MIN_THINKING_BUDGET}. Raise it or omit reasoning_effort.`,
    };
  }
  return { fields: { thinking: { type: "enabled", budget_tokens: fitted } } };
}

/** True when the request returns tool results to the assistant turn that called them. */
function continuesToolUseTurn(messages: OpenAiRequest["messages"]): boolean {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const role = (messages[i] as Loose).role;
    if (role === "tool") return true;
    if (role === "user") return false;
  }
  return false;
}

function forcesToolUse(toolChoice: Loose): boolean {
  return (
    toolChoice === "required" ||
    (typeof toolChoice === "object" &&
      toolChoice !== null &&
      toolChoice.type === "function")
  );
}

/** `low`, `low or high`, `low, medium, or high`. */
function formatAlternatives(values: readonly string[]): string {
  if (values.length <= 2) return values.join(" or ");
  return `${values.slice(0, -1).join(", ")}, or ${values.at(-1)}`;
}
