/**
 * Trim-and-retry for a model call the provider rejects as too long for the
 * context window, at the level of the single provider call.
 *
 * An agent run is a loop of provider calls (one per step), and tool results
 * grow the prompt between them, so the overflow usually arrives at a later
 * step — after earlier steps have already streamed to the consumer. Retrying
 * the provider call itself recovers that step in place: the loop's own state
 * and what the consumer has seen stay untouched, and only this call's prompt
 * is trimmed.
 */
import {
  type LanguageModelMiddleware,
  type ModelMessage,
  wrapLanguageModel,
} from "ai";
import type { LLMModel } from "@/clients/llm-client";
import logger from "@/logging";
import {
  type ContextLengthError,
  maxContextTrimAttempts,
  parseContextLengthError,
  trimMessagesToTokenLimit,
} from "@/routes/chat/context-trimming";

type WrapStreamOptions = Parameters<
  NonNullable<LanguageModelMiddleware["wrapStream"]>
>[0];
type StreamResult = Awaited<ReturnType<WrapStreamOptions["doStream"]>>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;
type Prompt = WrapStreamOptions["params"]["prompt"];

/**
 * Wrap `model` so a streamed call rejected for its context length is retried
 * with a trimmed prompt. Any other outcome passes through unchanged.
 */
export function withContextOverflowRetry(
  model: LLMModel,
  logContext: Record<string, unknown> = {},
): LLMModel {
  if (typeof model === "string" || model.specificationVersion !== "v3") {
    return model;
  }
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v3",
      wrapStream: async ({ doStream, params, model: inner }) => {
        let attempt = await openStream(doStream);
        let prompt = params.prompt;
        let trims = 0;
        while (attempt.contextError) {
          if (
            params.abortSignal?.aborted ||
            trims >= maxContextTrimAttempts(attempt.contextError)
          ) {
            break;
          }
          const trimmed = trimPrompt(prompt, attempt.contextError);
          // Nothing left to cut: the retry would be the same request.
          if (trimmed === null) break;
          trims++;
          logger.info(
            {
              ...logContext,
              maxTokens: attempt.contextError.maxInputTokens,
              requestedTokens: attempt.contextError.requestedTokens,
              originalMessages: prompt.length,
              trimmedMessages: trimmed.length,
            },
            "[ContextTrimming] retrying model call with trimmed prompt",
          );
          prompt = trimmed;
          attempt = await openStream(() =>
            inner.doStream({ ...params, prompt: trimmed }),
          );
        }
        return attempt.settle();
      },
    },
  });
}

// =============================================================================
// INTERNAL
// =============================================================================

interface OpenedStream {
  /** Set when the call was rejected for its context length. */
  contextError: ContextLengthError | null;
  /** The call's outcome as the caller would have seen it without the wrap. */
  settle: () => Promise<StreamResult>;
}

/**
 * Start a provider call and read just far enough to know whether it was
 * rejected for its context length. The rejection arrives either as the call
 * throwing (an HTTP 400) or as an error part before any content (a proxy that
 * had already committed the response).
 */
async function openStream(
  doStream: () => PromiseLike<StreamResult>,
): Promise<OpenedStream> {
  let result: StreamResult;
  try {
    result = await doStream();
  } catch (error) {
    return {
      contextError: parseContextLengthError(error),
      settle: () => Promise.reject(error),
    };
  }

  const reader = result.stream.getReader();
  const buffered: StreamPart[] = [];
  let ended = false;
  let contextError: ContextLengthError | null = null;
  while (true) {
    const next = await reader.read();
    if (next.done) {
      ended = true;
      break;
    }
    buffered.push(next.value);
    if (PREAMBLE_PART_TYPES.has(next.value.type)) continue;
    if (next.value.type === "error") {
      contextError = parseContextLengthError(next.value.error);
    }
    break;
  }

  if (contextError) {
    // This attempt is being replaced; release its response body.
    void reader.cancel().catch(() => {});
  }
  return {
    contextError,
    settle: async () => ({
      ...result,
      stream: new ReadableStream<StreamPart>({
        start(controller) {
          for (const part of buffered) controller.enqueue(part);
          if (ended) controller.close();
        },
        async pull(controller) {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        cancel: (reason) => reader.cancel(reason),
      }),
    }),
  };
}

/**
 * Trim the provider-level prompt, or null when there is nothing to cut. The
 * leading system messages are the agent's instructions: they are budgeted for
 * but never dropped.
 */
function trimPrompt(
  prompt: Prompt,
  contextError: ContextLengthError,
): Prompt | null {
  const instructionCount = prompt.findIndex((m) => m.role !== "system");
  if (instructionCount < 0) return null;
  const instructions = prompt.slice(0, instructionCount);
  // A provider-level message has the shape of a ModelMessage with its content
  // always in parts, so the message trimmer reads it as it is.
  const conversation = prompt.slice(
    instructionCount,
  ) as unknown as ModelMessage[];
  const trimmed = trimMessagesToTokenLimit({
    messages: conversation,
    maxTokens: contextError.maxInputTokens,
    requestedTokens: contextError.requestedTokens,
    requestedTokensIsLowerBound: contextError.requestedTokensIsLowerBound,
    systemPrompt: instructions.map((m) => m.content).join("\n"),
  });
  if (trimmed === conversation) return null;
  return [...instructions, ...trimmed.map(toPromptMessage)];
}

/** The trimmer writes text content as a string; the provider wants parts. */
function toPromptMessage(message: ModelMessage): Prompt[number] {
  if (message.role === "system" || typeof message.content !== "string") {
    return message as unknown as Prompt[number];
  }
  return {
    role: message.role,
    content: [{ type: "text", text: message.content }],
  } as Prompt[number];
}

/** Parts a provider emits before it has produced or refused anything. */
const PREAMBLE_PART_TYPES: ReadonlySet<string> = new Set([
  "stream-start",
  "response-metadata",
  "raw",
]);
