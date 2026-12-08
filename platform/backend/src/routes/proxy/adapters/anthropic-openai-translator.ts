import { randomUUID } from "node:crypto";
import { ApiError } from "@archestra/shared/types";
import type { Anthropic, OpenAi, UsageView } from "@/types";
import { assertModelRouterCacheControls } from "../model-router-cache-controls";
import { assertUnstructuredResponseFormat } from "../translated-response-format";
import type { OpenAiStreamUsage } from "./openai-sse-chunk";
import {
  type NormalizedContentPart,
  normalizeOpenAiContentParts,
  parseDataUrl,
  parseJsonObject,
  stringifyTextContent,
} from "./openai-translator-utils";

type OpenAiRequest = OpenAi.Types.ChatCompletionsRequest;
type OpenAiResponse = OpenAi.Types.ChatCompletionsResponse;
type AnthropicRequest = Anthropic.Types.MessagesRequest;
type AnthropicResponse = Anthropic.Types.MessagesResponse;
/**
 * The OpenAI usage object both wire shapes share. `OpenAiStreamUsage` names it
 * for the streaming chunk; a non-streaming `chat.completion` carries the very
 * same fields.
 */
type OpenAiUsage = OpenAiStreamUsage;

const DEFAULT_ANTHROPIC_MAX_TOKENS = 8192;

type LooseMessage = {
  role: string;
  content?: unknown;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: {
      name: string;
      arguments: string;
    };
  }>;
  tool_call_id?: string;
};

export interface AnthropicOpenaiContext {
  chatcmplId: string;
  createdUnix: number;
  requestedModel: string;
}

export function openaiToAnthropic(
  req: OpenAiRequest,
  options?: {
    /**
     * Add prompt-cache breakpoints when the client set none: one at the end
     * of the static prefix and one on the conversation's last block. For a
     * client that loops over a long conversation without caching it.
     */
    addCacheBreakpoints?: boolean;
  },
): {
  anthropicBody: AnthropicRequest;
  openaiContext: AnthropicOpenaiContext;
} {
  assertUnstructuredResponseFormat(req, "the Anthropic translation");
  const output = req as OpenAiRequest & {
    modalities?: string[];
    audio?: unknown;
  };
  if (
    output.audio !== undefined ||
    output.modalities?.some((modality) => modality !== "text")
  )
    throw new ApiError(400, "Anthropic translation supports only text output");
  if (req.tools?.some((tool) => tool.type !== "function"))
    throw new ApiError(
      400,
      "Anthropic translation supports only function tools",
    );
  assertModelRouterCacheControls("anthropic", req);
  const loose = req as OpenAiRequest & {
    stop?: string | string[] | null;
    top_p?: number | null;
  };
  const system: string[] = [];
  const systemBlocks: Array<Record<string, unknown>> = [];
  const messages: AnthropicRequest["messages"] = [];

  for (const message of req.messages as LooseMessage[]) {
    if (message.role === "system" || message.role === "developer") {
      system.push(stringifyTextContent(message.content));
      const blocks = cacheableContentBlocks(message.content);
      if (blocks.some((block) => block.type !== "text")) {
        if (blocks.some((block) => block.cache_control !== undefined))
          throw new ApiError(
            400,
            "Anthropic system cache_control requires text content",
          );
      }
      const textBlocks = blocks.filter((block) => block.type === "text");
      applyMessageCacheControl(textBlocks, message);
      if (systemBlocks.length > 0 && textBlocks.length > 0)
        textBlocks[0].text = `\n\n${textBlocks[0].text}`;
      systemBlocks.push(...textBlocks);
      continue;
    }

    if (message.role === "user") {
      const blocks = cacheableContentBlocks(message.content);
      applyMessageCacheControl(blocks, message);
      messages.push({
        role: "user",
        content:
          typeof message.content === "string" &&
          readCacheControl(message) === undefined
            ? message.content
            : (blocks as AnthropicUserContent),
      });
      continue;
    }

    if (message.role === "assistant") {
      const text = stringifyTextContent(message.content);
      const blocks = cacheableContentBlocks(message.content);
      const content: Array<Record<string, unknown>> = blocks.some(
        (block) => block.cache_control !== undefined,
      )
        ? blocks
        : text
          ? [{ type: "text", text }]
          : [];
      for (const toolCall of message.tool_calls ?? []) {
        if (toolCall.type !== "function") continue;
        content.push({
          type: "tool_use",
          id: toolCall.id,
          name: toolCall.function.name,
          input: parseJsonObject(toolCall.function.arguments),
        });
      }
      applyMessageCacheControl(content, message);
      messages.push({
        role: "assistant",
        content:
          content.length > 0
            ? (content as AnthropicRequest["messages"][number]["content"])
            : "",
      });
      continue;
    }

    if (message.role === "tool") {
      // Anthropic tool_result content accepts text and image blocks, so forward
      // images returned by a tool instead of flattening them to text. Text-only
      // results stay a plain string to match prior behavior.
      const blocks = cacheableContentBlocks(message.content);
      const hasMedia = blocks.some((part) => part.type !== "text");
      const cache_control = readCacheControl(message);
      messages.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: message.tool_call_id ?? "",
            content:
              hasMedia ||
              blocks.some((block) => block.cache_control !== undefined)
                ? (blocks as AnthropicToolResultContent)
                : stringifyTextContent(message.content),
            ...(cache_control !== undefined ? { cache_control } : {}),
          },
        ],
      });
      continue;
    }
    if (readCacheControl(message) !== undefined)
      throw new ApiError(
        400,
        "Unsupported Anthropic message with cache_control",
      );
  }

  // All results of a parallel tool turn must be in one user message, before
  // any sibling text/images. OpenAI represents those results as separate turns.
  for (let index = 1; index < messages.length;) {
    const previous = messages[index - 1];
    const current = messages[index];
    if (
      previous.role === "user" &&
      current.role === "user" &&
      Array.isArray(previous.content) &&
      previous.content.some((part) => part.type === "tool_result") &&
      // Keep an explicit cache boundary separate from subsequent user content.
      (!previous.content.some(
        (part) => "cache_control" in part && part.cache_control !== undefined,
      ) ||
        (Array.isArray(current.content) &&
          current.content.some((part) => part.type === "tool_result")))
    ) {
      previous.content.push(
        ...(typeof current.content === "string"
          ? [{ type: "text" as const, text: current.content }]
          : current.content),
      );
      messages.splice(index, 1);
    } else index++;
  }

  const anthropicBody: AnthropicRequest = {
    model: req.model,
    max_tokens:
      req.max_tokens ??
      req.max_completion_tokens ??
      DEFAULT_ANTHROPIC_MAX_TOKENS,
    messages,
    stream: req.stream === true ? true : undefined,
  };

  if (system.length > 0) {
    anthropicBody.system = systemBlocks.some(
      (block) => block.cache_control !== undefined,
    )
      ? (systemBlocks as AnthropicRequest["system"])
      : system.join("\n\n");
  }

  const cache_control = readCacheControl(req);
  if (cache_control !== undefined) anthropicBody.cache_control = cache_control;

  if (req.temperature !== undefined && req.temperature !== null) {
    anthropicBody.temperature = req.temperature;
  }

  if (loose.top_p !== undefined && loose.top_p !== null) {
    anthropicBody.top_p = loose.top_p;
  }

  if (loose.stop !== undefined && loose.stop !== null) {
    anthropicBody.stop_sequences = Array.isArray(loose.stop)
      ? loose.stop
      : [loose.stop];
  }

  if (req.tools) {
    anthropicBody.tools = req.tools
      .filter((tool) => {
        if (tool.type !== "function" && readCacheControl(tool) !== undefined)
          throw new ApiError(
            400,
            "Anthropic cache_control requires a function tool",
          );
        return tool.type === "function";
      })
      .map((tool) => {
        const outer = readCacheControl(tool);
        const inner = readCacheControl(tool.function);
        if (
          outer !== undefined &&
          inner !== undefined &&
          outer.ttl !== inner.ttl
        )
          throw new ApiError(
            400,
            "Conflicting Anthropic cache_control on tool and function",
          );
        const cache_control = outer ?? inner;
        return {
          name: tool.function.name,
          description: tool.function.description,
          input_schema: tool.function.parameters ?? { type: "object" },
          ...(cache_control !== undefined ? { cache_control } : {}),
        };
      });
  }

  if (req.tool_choice) {
    anthropicBody.tool_choice = toAnthropicToolChoice(req.tool_choice);
  }

  if (options?.addCacheBreakpoints && !carriesCacheControl(anthropicBody))
    addCacheBreakpoints(anthropicBody);

  return {
    anthropicBody,
    openaiContext: {
      chatcmplId: `chatcmpl-${randomUUID()}`,
      createdUnix: Math.floor(Date.now() / 1000),
      requestedModel: req.model,
    },
  };
}

export function anthropicResponseToOpenai(
  response: AnthropicResponse,
  ctx: AnthropicOpenaiContext,
): OpenAiResponse {
  let text = "";
  const toolCalls: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }> = [];

  for (const block of response.content) {
    if (block.type === "text") {
      text += block.text;
      continue;
    }

    if (block.type === "tool_use") {
      toolCalls.push({
        id: block.id,
        type: "function",
        function: {
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
  }

  const usage = anthropicUsageToOpenai(response.usage);

  return {
    id: ctx.chatcmplId,
    object: "chat.completion",
    created: ctx.createdUnix,
    model: ctx.requestedModel,
    choices: [
      {
        index: 0,
        logprobs: null,
        finish_reason: mapStopReason(response.stop_reason),
        message: {
          role: "assistant",
          content: text || null,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
      },
    ],
    usage,
  } as OpenAiResponse;
}

/**
 * Map Anthropic's `usage` onto the OpenAI usage fields.
 *
 * Anthropic reports `input_tokens` as the prompt tokens that MISSED the cache;
 * `cache_read_input_tokens` and `cache_creation_input_tokens` are counted
 * separately and are not included in it. OpenAI's `prompt_tokens` is the gross
 * prompt count, with cache hits repeated as a subset in
 * `prompt_tokens_details.cached_tokens`. Forwarding `input_tokens` straight
 * across therefore drops the cached prefix entirely: a turn that reads 90k
 * tokens back from the cache and misses on 4 reports `prompt_tokens: 4`, and
 * the cache read is unrecoverable from the wire.
 *
 * Cache writes remain a separate subset so clients and pooled transports can
 * recover uncached input and apply the provider's write tariff.
 */
function anthropicUsageToOpenai(
  usage: AnthropicResponse["usage"],
): OpenAiUsage {
  return buildOpenAiUsage({
    uncachedInputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
    cacheWrite1hTokens:
      usage.cache_creation?.ephemeral_1h_input_tokens ?? undefined,
  });
}

/**
 * Same mapping as `anthropicUsageToOpenai`, but from the stream accumulator,
 * whose `UsageView` carries the same uncached-input normalization. Streaming
 * and non-streaming answer the same route, so they must report the same numbers
 * for the same turn.
 */
export function anthropicUsageViewToOpenai(
  usage: UsageView | null | undefined,
): OpenAiUsage | undefined {
  if (!usage) {
    return undefined;
  }
  return buildOpenAiUsage({
    uncachedInputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    cacheWrite1hTokens: usage.cacheWrite1hTokens,
  });
}

function buildOpenAiUsage(params: {
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens?: number;
}): OpenAiUsage {
  const promptTokens =
    params.uncachedInputTokens +
    params.cacheReadTokens +
    params.cacheWriteTokens;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: params.outputTokens,
    total_tokens: promptTokens + params.outputTokens,
    // Omitted rather than zeroed when nothing was cached, so the field's
    // presence still means "this provider reported cache usage".
    ...(params.cacheReadTokens > 0 || params.cacheWriteTokens > 0
      ? {
          prompt_tokens_details: {
            cached_tokens: params.cacheReadTokens,
            ...(params.cacheWriteTokens > 0
              ? { cache_write_tokens: params.cacheWriteTokens }
              : {}),
            ...((params.cacheWrite1hTokens ?? 0) > 0
              ? { cache_write_1h_tokens: params.cacheWrite1hTokens }
              : {}),
          },
        }
      : {}),
  };
}

export function mapStopReason(
  reason: AnthropicResponse["stop_reason"],
): "stop" | "length" | "tool_calls" | "content_filter" {
  if (reason === "max_tokens" || reason === "model_context_window_exceeded")
    return "length";
  if (reason === "tool_use") return "tool_calls";
  if (reason === "refusal") return "content_filter";
  if (reason === "stop_sequence" || reason === "end_turn") return "stop";
  return "stop";
}

type AnthropicUserContent = AnthropicRequest["messages"][number]["content"];
type AnthropicToolResultContent = NonNullable<
  Extract<
    Extract<AnthropicUserContent, readonly unknown[]>[number],
    { type: "tool_result" }
  >["content"]
>;

/** Whether any part of a translated request asks for prompt caching. */
function carriesCacheControl(body: AnthropicRequest): boolean {
  const marked = (value: unknown): boolean =>
    !!value &&
    typeof value === "object" &&
    "cache_control" in value &&
    value.cache_control !== undefined &&
    value.cache_control !== null;
  const markedBlocks = (content: unknown): boolean =>
    Array.isArray(content) &&
    content.some(
      (block) =>
        marked(block) ||
        (block?.type === "tool_result" && markedBlocks(block.content)),
    );
  return (
    marked(body) ||
    markedBlocks(body.system) ||
    body.messages.some((message) => markedBlocks(message.content)) ||
    (body.tools ?? []).some(marked)
  );
}

/**
 * Two explicit breakpoints with the default 5-minute lifetime (never the
 * top-level automatic field, which some Bedrock-served models reject). The
 * cache prefix runs tools, then system, then messages: the first breakpoint
 * ends the static prefix on the last system block, or on the last tool
 * without one. The second sits on the last cacheable block of the
 * conversation, so each request of an agent loop reads what the one before
 * it wrote. Plain-string messages are sent as one text block, so the shared
 * prefix has the same shape from one request to the next.
 */
function addCacheBreakpoints(body: AnthropicRequest): void {
  const marker = { type: "ephemeral" as const };
  const markSystem = (): boolean => {
    if (typeof body.system === "string") {
      if (body.system.trim() === "") return false;
      body.system = [
        { type: "text", text: body.system, cache_control: marker },
      ] as AnthropicRequest["system"];
      return true;
    }
    return markLastCacheableBlock(body.system, marker);
  };
  if (!markSystem() && body.tools && body.tools.length > 0) {
    const last = body.tools.length - 1;
    body.tools[last] = { ...body.tools[last], cache_control: marker };
  }
  // Every message keeps one form on every request of the loop: a plain
  // string is sent as one text block whether or not it holds the marker, so
  // only the marker moves (the documented multi-turn pattern).
  for (const message of body.messages) {
    if (typeof message.content === "string" && message.content.trim() !== "")
      message.content = [{ type: "text", text: message.content }];
  }
  for (let index = body.messages.length - 1; index >= 0; index--) {
    if (markLastCacheableBlock(body.messages[index].content, marker)) return;
  }
}

/**
 * Marks the last block a breakpoint can sit on, walking back past empty
 * text and thinking blocks. The block is replaced, never changed in place:
 * it may be the client's own object.
 */
function markLastCacheableBlock(
  blocks: unknown,
  marker: { type: "ephemeral" },
): boolean {
  if (!Array.isArray(blocks)) return false;
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index] as { type?: unknown; text?: unknown };
    if (
      typeof block?.type !== "string" ||
      !CACHEABLE_BLOCK_TYPES.has(block.type) ||
      (block.type === "text" &&
        (typeof block.text !== "string" || block.text.trim() === ""))
    )
      continue;
    blocks[index] = { ...block, cache_control: marker };
    return true;
  }
  return false;
}

/** Blocks Anthropic lets a cache breakpoint sit on. */
const CACHEABLE_BLOCK_TYPES = new Set([
  "text",
  "image",
  "tool_use",
  "tool_result",
  "document",
]);

function readCacheControl(
  value: unknown,
): { type: "ephemeral"; ttl?: "5m" | "1h" } | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    !("cache_control" in value) ||
    value.cache_control === undefined ||
    value.cache_control === null
  )
    return undefined;
  const control = value.cache_control;
  if (
    !control ||
    typeof control !== "object" ||
    !("type" in control) ||
    control.type !== "ephemeral" ||
    ("ttl" in control &&
      control.ttl !== undefined &&
      control.ttl !== "5m" &&
      control.ttl !== "1h")
  ) {
    throw new ApiError(
      400,
      "Anthropic cache_control requires type ephemeral and an optional 5m or 1h ttl",
    );
  }
  return control as { type: "ephemeral"; ttl?: "5m" | "1h" };
}

function applyMessageCacheControl(
  blocks: Array<Record<string, unknown>>,
  message: unknown,
): void {
  const control = readCacheControl(message);
  if (control === undefined) return;
  const last = blocks.at(-1);
  if (!last)
    throw new ApiError(
      400,
      "Anthropic cache_control requires cacheable message content",
    );
  const existing = readCacheControl(last);
  if (
    existing !== undefined &&
    (existing.type !== control.type || existing.ttl !== control.ttl)
  )
    throw new ApiError(
      400,
      "Conflicting Anthropic cache_control on message and final content block",
    );
  last.cache_control = control;
}

function cacheableContentBlocks(
  content: unknown,
): Array<Record<string, unknown>> {
  if (typeof content === "string")
    return content ? [{ type: "text", text: content }] : [];
  const blocks: Array<Record<string, unknown>> = [];
  for (const raw of Array.isArray(content) ? content : []) {
    const cache_control = readCacheControl(raw);
    let converted: Array<Record<string, unknown>>;
    try {
      converted = normalizeOpenAiContentParts([raw], {
        rejectUnsupported: true,
      }).flatMap((part) => {
        const block = normalizedPartToAnthropicBlock(part);
        return block && !(block.type === "text" && block.text === "")
          ? [block]
          : [];
      });
    } catch (error) {
      if (cache_control !== undefined && error instanceof ApiError)
        throw new ApiError(
          400,
          "Unsupported Anthropic content part with cache_control",
        );
      throw error;
    }
    if (cache_control !== undefined && converted.length === 0)
      throw new ApiError(
        400,
        "Unsupported Anthropic content part with cache_control",
      );
    for (const block of converted)
      blocks.push({
        ...block,
        ...(cache_control !== undefined ? { cache_control } : {}),
      });
  }
  return blocks;
}

function normalizedPartToAnthropicBlock(
  part: NormalizedContentPart,
): Record<string, unknown> | null {
  switch (part.kind) {
    case "text":
      return { type: "text", text: part.text };
    case "image": {
      const inline = parseDataUrl(part.url);
      if (inline) {
        return {
          type: "image",
          source: {
            type: "base64",
            media_type: inline.mimeType,
            data: inline.data,
          },
        };
      }
      if (/^https?:\/\//i.test(part.url)) {
        return { type: "image", source: { type: "url", url: part.url } };
      }
      throw new ApiError(
        400,
        "Anthropic translation requires an inline image or HTTP image URL",
      );
    }
    case "file": {
      const inline = parseDataUrl(part.fileData);
      if (!inline || inline.mimeType !== "application/pdf")
        throw new ApiError(
          400,
          "Anthropic translation supports only inline PDF files",
        );
      return {
        type: "document",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: inline.data,
        },
      };
    }
    case "audio":
      throw new ApiError(
        400,
        "Anthropic translation does not support audio input",
      );
  }
}

function toAnthropicToolChoice(
  toolChoice: OpenAiRequest["tool_choice"],
): AnthropicRequest["tool_choice"] {
  if (toolChoice === "required") return { type: "any" };
  if (toolChoice === "none") return { type: "none" };
  if (
    typeof toolChoice === "object" &&
    toolChoice?.type === "function" &&
    toolChoice.function?.name
  ) {
    return {
      type: "tool",
      name: toolChoice.function.name,
    };
  }
  return { type: "auto" };
}
