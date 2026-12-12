import { type ModelMessage, simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, test, vi } from "vitest";
import { EmptyModelResponseError } from "@/routes/chat/errors";
import {
  isRetryableEmptyFinishReason,
  probeFirstRenderableEvent,
  runAgentStream,
  type StreamProbeEvent,
} from "./agent-run-stream";

// builds a real async iterator over the given events; `onReturn` records whether
// the iterator was cancelled (which would cancel the underlying stream).
function iteratorOf(
  events: StreamProbeEvent[],
  onReturn?: () => void,
): AsyncIterator<StreamProbeEvent> {
  let index = 0;
  return {
    next() {
      if (index < events.length) {
        return Promise.resolve({ value: events[index++], done: false });
      }
      return Promise.resolve({ value: undefined, done: true });
    },
    return() {
      onReturn?.();
      return Promise.resolve({ value: undefined, done: true });
    },
  };
}

describe("probeFirstRenderableEvent", () => {
  test("returns renderable on the first text-delta", async () => {
    const events: StreamProbeEvent[] = [
      { type: "start" },
      { type: "start-step" },
      { type: "text-start" },
      { type: "text-delta" },
      { type: "finish", finishReason: "stop" },
    ];

    expect(await probeFirstRenderableEvent(iteratorOf(events))).toEqual({
      kind: "renderable",
    });
  });

  test("reports empty when a text part opens and closes with no text", async () => {
    // OpenAI-compatible streams open with `content: ""`; the AI SDK opens a
    // text part for it and drops the empty delta.
    const events: StreamProbeEvent[] = [
      { type: "start" },
      { type: "start-step" },
      { type: "text-start" },
      { type: "text-end" },
      { type: "finish-step" },
      { type: "finish", finishReason: "length" },
    ];

    expect(await probeFirstRenderableEvent(iteratorOf(events))).toEqual({
      kind: "empty",
      finishReason: "length",
    });
  });

  test("returns renderable on the first text after a text part opens", async () => {
    const events: StreamProbeEvent[] = [
      { type: "text-start" },
      // the AI SDK forwards a text delta only when it has text
      { type: "text-delta" },
    ];

    expect(await probeFirstRenderableEvent(iteratorOf(events))).toEqual({
      kind: "renderable",
    });
  });

  test("treats a tool-only turn as renderable, not empty", async () => {
    const events: StreamProbeEvent[] = [
      { type: "start" },
      { type: "start-step" },
      { type: "tool-input-start" },
      { type: "tool-call" },
      { type: "finish", finishReason: "tool-calls" },
    ];

    expect(await probeFirstRenderableEvent(iteratorOf(events))).toEqual({
      kind: "renderable",
    });
  });

  test("reports abortive when a tool call starts but the turn finishes without a tool-call", async () => {
    const events: StreamProbeEvent[] = [
      { type: "start" },
      { type: "start-step" },
      { type: "tool-input-start" },
      { type: "tool-input-delta" },
      { type: "finish-step", finishReason: "tool-calls" },
      { type: "finish", finishReason: "tool-calls" },
    ];

    expect(await probeFirstRenderableEvent(iteratorOf(events))).toEqual({
      kind: "abortive",
      finishReason: "tool-calls",
    });
  });

  test("reports abortive when a tool-input stream ends without any finish event", async () => {
    const events: StreamProbeEvent[] = [
      { type: "start" },
      { type: "tool-input-start" },
      { type: "tool-input-delta" },
    ];

    expect(await probeFirstRenderableEvent(iteratorOf(events))).toEqual({
      kind: "abortive",
      finishReason: "unknown",
    });
  });

  test("a completed tool call after tool-input streaming is renderable, not abortive", async () => {
    const events: StreamProbeEvent[] = [
      { type: "start" },
      { type: "tool-input-start" },
      { type: "tool-input-delta" },
      { type: "tool-input-end" },
      { type: "tool-call" },
      { type: "finish", finishReason: "tool-calls" },
    ];

    expect(await probeFirstRenderableEvent(iteratorOf(events))).toEqual({
      kind: "renderable",
    });
  });

  test("treats a resume turn opening with tool-output-denied as renderable", async () => {
    const events: StreamProbeEvent[] = [
      { type: "start" },
      { type: "start-step" },
      { type: "tool-output-denied" },
      { type: "finish", finishReason: "stop" },
    ];

    expect(await probeFirstRenderableEvent(iteratorOf(events))).toEqual({
      kind: "renderable",
    });
  });

  test("treats a tool-error opening as renderable", async () => {
    const events: StreamProbeEvent[] = [
      { type: "start" },
      { type: "tool-error" },
      { type: "finish", finishReason: "stop" },
    ];

    expect(await probeFirstRenderableEvent(iteratorOf(events))).toEqual({
      kind: "renderable",
    });
  });

  test("treats a reasoning-only opening as renderable", async () => {
    const events: StreamProbeEvent[] = [
      { type: "start" },
      { type: "reasoning-start" },
    ];

    expect(await probeFirstRenderableEvent(iteratorOf(events))).toEqual({
      kind: "renderable",
    });
  });

  test("reports empty with finishReason when the turn finishes with no content", async () => {
    const events: StreamProbeEvent[] = [
      { type: "start" },
      { type: "start-step" },
      { type: "finish-step", finishReason: "stop" },
      { type: "finish", finishReason: "stop" },
    ];

    expect(await probeFirstRenderableEvent(iteratorOf(events))).toEqual({
      kind: "empty",
      finishReason: "stop",
    });
  });

  test("surfaces the provider's raw finish reason on an empty error finish", async () => {
    const events: StreamProbeEvent[] = [
      { type: "start" },
      { type: "start-step" },
      {
        type: "finish-step",
        finishReason: "error",
        rawFinishReason: "MALFORMED_FUNCTION_CALL",
      },
      {
        type: "finish",
        finishReason: "error",
        rawFinishReason: "MALFORMED_FUNCTION_CALL",
      },
    ];

    expect(await probeFirstRenderableEvent(iteratorOf(events))).toEqual({
      kind: "empty",
      finishReason: "error",
      rawFinishReason: "MALFORMED_FUNCTION_CALL",
    });
  });

  test("reports empty with unknown when the stream ends without a finish event", async () => {
    const events: StreamProbeEvent[] = [{ type: "start" }];

    expect(await probeFirstRenderableEvent(iteratorOf(events))).toEqual({
      kind: "empty",
      finishReason: "unknown",
    });
  });

  test("surfaces an error event before any content", async () => {
    const boom = new Error("provider exploded");
    const events: StreamProbeEvent[] = [
      { type: "start" },
      { type: "error", error: boom },
    ];

    expect(await probeFirstRenderableEvent(iteratorOf(events))).toEqual({
      kind: "error",
      error: boom,
    });
  });

  test("surfaces a thrown error from the iterator", async () => {
    const boom = new Error("context length exceeded");
    const iterator: AsyncIterator<StreamProbeEvent> = {
      next() {
        return Promise.reject(boom);
      },
    };

    expect(await probeFirstRenderableEvent(iterator)).toEqual({
      kind: "error",
      error: boom,
    });
  });

  test("reports aborted when the stream is aborted before content", async () => {
    const events: StreamProbeEvent[] = [
      { type: "start" },
      { type: "abort", reason: "user stopped" } as StreamProbeEvent,
    ];

    expect(await probeFirstRenderableEvent(iteratorOf(events))).toEqual({
      kind: "aborted",
    });
  });

  test("does not cancel the iterator when it finds content (so the merge can replay)", async () => {
    let returned = false;
    const events: StreamProbeEvent[] = [
      { type: "start" },
      { type: "text-delta" },
      { type: "finish", finishReason: "stop" },
    ];

    await probeFirstRenderableEvent(
      iteratorOf(events, () => {
        returned = true;
      }),
    );

    expect(returned).toBe(false);
  });
});

describe("isRetryableEmptyFinishReason", () => {
  test("does not retry on deterministic terminal reasons", () => {
    expect(isRetryableEmptyFinishReason("length")).toBe(false);
    expect(isRetryableEmptyFinishReason("content-filter")).toBe(false);
    expect(isRetryableEmptyFinishReason("tool-calls")).toBe(false);
  });
});

// A `LanguageModelV3StreamResult` (one per simulated doStream call). The mock
// model is the only mocked boundary — real `streamText` drives the recovery.
type StreamResult = Extract<
  NonNullable<ConstructorParameters<typeof MockLanguageModelV3>[0]>["doStream"],
  { stream: unknown }
>;
type ModelStreamPart =
  StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

function streamResult(chunks: ModelStreamPart[]): StreamResult {
  return { stream: simulateReadableStream({ chunks }) };
}

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

function finished(unified: "stop" | "tool-calls" | "error" | "length") {
  return { unified, raw: unified };
}

function renderableChunks(): ModelStreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "1" },
    { type: "text-delta", id: "1", delta: "hi" },
    { type: "text-end", id: "1" },
    { type: "finish", finishReason: finished("stop"), usage },
  ];
}

function emptyChunks(): ModelStreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "finish", finishReason: finished("stop"), usage },
  ];
}

// The shape an OpenAI-compatible stream takes when it ends at the output cap
// before any text: an opening empty content delta, then `length`.
function emptyTextLengthChunks(): ModelStreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "1" },
    { type: "text-delta", id: "1", delta: "" },
    { type: "text-end", id: "1" },
    { type: "finish", finishReason: finished("length"), usage },
  ];
}

function abortiveChunks(): ModelStreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "tool-input-start", id: "t1", toolName: "foo" },
    { type: "tool-input-delta", id: "t1", delta: "{" },
    { type: "finish", finishReason: finished("tool-calls"), usage },
  ];
}

// An abortive tool call truncated by the output-token cap (finishReason
// "length") — deterministic in the payload size, so it must not be retried.
function abortiveLengthChunks(): ModelStreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "tool-input-start", id: "t1", toolName: "foo" },
    { type: "tool-input-delta", id: "t1", delta: "{" },
    { type: "finish", finishReason: finished("length"), usage },
  ];
}

function errorChunks(error: Error): ModelStreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "error", error },
    { type: "finish", finishReason: finished("error"), usage },
  ];
}

// The rejection OpenAI returns for `reasoning.summary` from an unverified
// organization; the strip-retry detection matches the message fragment.
function reasoningSummaryVerificationError(): Error {
  return new Error(
    "Your organization must be verified to generate reasoning summaries. Please go to: https://platform.openai.com/settings/organization/general and click on Verify Organization.",
  );
}

// Bedrock's rejection of a replayed Anthropic thinking block whose signature
// was produced under a different system prompt.
function thinkingSignatureRejection(): Error {
  return new Error(
    "Bedrock API error (400): The model returned the following errors: messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. The `system` prompt differs from the one this block was created with.",
  );
}

// drains the returned stream's fullStream so simulated streams don't leak.
async function drain(result: { fullStream: AsyncIterable<unknown> }) {
  for await (const _ of result.fullStream) {
    // no-op
  }
}

// Returns a fresh simulated stream per `doStream` call (a single-use
// ReadableStream cannot be replayed across attempts). Calls past the provided
// list reuse the last entry so an unexpected extra attempt fails loudly on the
// assertion rather than on stream exhaustion.
function modelFor(...calls: ModelStreamPart[][]): MockLanguageModelV3 {
  let attempt = 0;
  return new MockLanguageModelV3({
    doStream: async () => {
      const chunks = calls[Math.min(attempt, calls.length - 1)];
      attempt++;
      return streamResult(chunks);
    },
  });
}

describe("runAgentStream", () => {
  test("returns immediately on a renderable first event, without retrying", async () => {
    const model = modelFor(renderableChunks());

    const { result } = await runAgentStream({
      config: { model, prompt: "hello" },
    });
    await drain(result);

    expect(model.doStreamCalls).toHaveLength(1);
    expect(await result.text).toBe("hi");
  });

  test("retries an empty response to the cap, then throws EmptyModelResponseError", async () => {
    const model = modelFor(emptyChunks(), emptyChunks(), emptyChunks());
    const onEmptyResponseExhausted = vi.fn(async () => {});

    await expect(
      runAgentStream({
        config: { model, prompt: "hello" },
        recovery: { onEmptyResponseExhausted },
      }),
    ).rejects.toBeInstanceOf(EmptyModelResponseError);

    expect(model.doStreamCalls).toHaveLength(3);
    expect(onEmptyResponseExhausted).toHaveBeenCalledTimes(1);
  });

  test("stops after an empty length-capped turn and preserves state before throwing", async () => {
    const model = modelFor(emptyTextLengthChunks());
    const onEmptyResponseExhausted = vi.fn(async () => {});

    const error = await runAgentStream({
      config: { model, prompt: "hello" },
      recovery: { onEmptyResponseExhausted },
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(EmptyModelResponseError);
    expect(error).toMatchObject({ finishReason: "length", attempts: 1 });
    expect(model.doStreamCalls).toHaveLength(1);
    expect(onEmptyResponseExhausted).toHaveBeenCalledTimes(1);
  });

  test("retries an empty response, then commits the renderable retry", async () => {
    const model = modelFor(emptyChunks(), renderableChunks());

    const { result } = await runAgentStream({
      config: { model, prompt: "hello" },
    });
    await drain(result);

    expect(model.doStreamCalls).toHaveLength(2);
    expect(await result.text).toBe("hi");
  });

  test("retries an abortive tool call, then surfaces the abortive result on exhaustion", async () => {
    const model = modelFor(abortiveChunks(), abortiveChunks());

    const { result } = await runAgentStream({
      config: { model, prompt: "hello" },
    });
    await drain(result);

    expect(model.doStreamCalls).toHaveLength(2);
  });

  test("does not retry a `length`-truncated tool call and exposes its finishReason", async () => {
    // A renderable second attempt is provided but must never be reached: a
    // length truncation re-truncates, so it is surfaced on the first attempt.
    const model = modelFor(abortiveLengthChunks(), renderableChunks());

    const { result, getAbortiveFinishReason } = await runAgentStream({
      config: { model, prompt: "hello" },
    });
    await drain(result);

    expect(model.doStreamCalls).toHaveLength(1);
    // The tracker classifies the abortive turn from this, since onStepFinish may
    // have fired during the probe (before the caller committed the result).
    expect(getAbortiveFinishReason()).toBe("length");
  });

  test("a renderable turn exposes no abortive finishReason", async () => {
    const model = modelFor(renderableChunks());

    const { result, getAbortiveFinishReason } = await runAgentStream({
      config: { model, prompt: "hello" },
    });
    await drain(result);

    expect(getAbortiveFinishReason()).toBeNull();
  });

  test("trims and retries on a context-length rejection when messages are present", async () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "a".repeat(400) },
      { role: "assistant", content: "b".repeat(400) },
      { role: "user", content: "c".repeat(400) },
    ];
    const model = modelFor(
      errorChunks(new Error("maximum input length of 5 tokens")),
      renderableChunks(),
    );

    const { result } = await runAgentStream({
      config: { model, messages },
    });
    await drain(result);

    expect(model.doStreamCalls).toHaveLength(2);
    // the retry resends a trimmed (shorter) message list
    expect(model.doStreamCalls[1].prompt.length).toBeLessThan(
      model.doStreamCalls[0].prompt.length,
    );
    expect(await result.text).toBe("hi");
  });

  test("trims and retries when Bedrock relays the model's over-length rejection", async () => {
    // The failure this guards: a long Claude-on-Bedrock conversation is
    // rejected mid-turn, and because the message never matched the shapes the
    // retry knew about, the run surfaced a hard 400 to the user instead of
    // recovering. The body is the proxy envelope the chat actually receives.
    const messages: ModelMessage[] = [
      { role: "user", content: "a".repeat(400) },
      { role: "assistant", content: "b".repeat(400) },
      { role: "user", content: "c".repeat(400) },
    ];
    const model = modelFor(
      errorChunks(
        new Error(
          '{"error":{"message":"Bedrock API error (400): The model returned the following errors: prompt is too long: 1000034 tokens > 1000000 maximum","type":"api_validation_error"}}',
        ),
      ),
      renderableChunks(),
    );

    const { result } = await runAgentStream({
      config: { model, messages },
    });
    await drain(result);

    expect(model.doStreamCalls).toHaveLength(2);
    // The provider reports both counts here, so the retry sizes itself from the
    // payload's real chars-per-token ratio rather than the 4-chars default.
    // Message count is not the signal — a trim note replaces what it drops — so
    // compare what the retry actually weighs.
    const promptChars = (call: (typeof model.doStreamCalls)[number]) =>
      JSON.stringify(call.prompt).length;
    expect(promptChars(model.doStreamCalls[1])).toBeLessThan(
      promptChars(model.doStreamCalls[0]),
    );
    expect(await result.text).toBe("hi");
  });

  test("strips reasoningSummary and retries when the OpenAI org is not verified for summaries", async () => {
    const model = modelFor(
      errorChunks(reasoningSummaryVerificationError()),
      renderableChunks(),
    );
    const onReasoningSummaryUnsupported = vi.fn(async () => {});

    const { result } = await runAgentStream({
      config: {
        model,
        prompt: "hello",
        providerOptions: { openai: { store: false, reasoningSummary: "auto" } },
      },
      recovery: { onReasoningSummaryUnsupported },
    });
    await drain(result);

    expect(model.doStreamCalls).toHaveLength(2);
    // the retry drops only the summary option; store:false must survive
    expect(model.doStreamCalls[1]?.providerOptions?.openai).toEqual({
      store: false,
    });
    expect(onReasoningSummaryUnsupported).toHaveBeenCalledTimes(1);
    expect(await result.text).toBe("hi");
  });

  test("continues the strip-retry when the unsupported callback itself fails", async () => {
    const model = modelFor(
      errorChunks(reasoningSummaryVerificationError()),
      renderableChunks(),
    );
    const onReasoningSummaryUnsupported = vi.fn(async () => {
      throw new Error("cache unavailable");
    });

    const { result } = await runAgentStream({
      config: {
        model,
        prompt: "hello",
        providerOptions: { openai: { store: false, reasoningSummary: "auto" } },
      },
      recovery: { onReasoningSummaryUnsupported },
    });
    await drain(result);

    // the callback is bookkeeping; its failure must not cost the recovery
    expect(model.doStreamCalls).toHaveLength(2);
    expect(await result.text).toBe("hi");
  });

  test("does not strip-retry a verification error when no reasoningSummary was requested", async () => {
    // Nothing to strip means retrying reproduces the same rejection — the
    // error must surface through the merge instead of a futile silent retry.
    const model = modelFor(
      errorChunks(reasoningSummaryVerificationError()),
      renderableChunks(),
    );
    const onReasoningSummaryUnsupported = vi.fn(async () => {});

    const { result } = await runAgentStream({
      config: {
        model,
        prompt: "hello",
        providerOptions: { openai: { store: false } },
      },
      recovery: { onReasoningSummaryUnsupported },
    });
    await drain(result);

    expect(model.doStreamCalls).toHaveLength(1);
    expect(onReasoningSummaryUnsupported).not.toHaveBeenCalled();
  });

  test.each([
    ["thinking signature", thinkingSignatureRejection()],
    [
      "redacted GPT reasoning",
      new Error(
        "Bedrock API error (400): The model returned the following errors: messages.1.content.0: Invalid `data` in `redacted_thinking` block",
      ),
    ],
    [
      "Claude reasoning text",
      new Error(
        "This model doesn't support the reasoningContent.reasoningText.text field for assistant messages. Remove reasoningContent.reasoningText.text and try again.",
      ),
    ],
    [
      "wrapped response body",
      new Error("Provider request failed", {
        cause: {
          responseBody: JSON.stringify({
            message: "Invalid `data` in `redacted_thinking` block",
          }),
        },
      }),
    ],
  ])(
    "drops replayed reasoning and retries a %s rejection",
    async (_label, error) => {
      const model = modelFor(errorChunks(error), renderableChunks());
      const messages: ModelMessage[] = [
        { role: "user", content: "first" },
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "thinking",
              providerOptions: { bedrock: { signature: "sig" } },
            },
            { type: "text", text: "answer" },
          ],
        },
        { role: "user", content: "second" },
      ];

      const originalMessages = structuredClone(messages);
      const { result } = await runAgentStream({ config: { model, messages } });
      await drain(result);

      expect(messages).toEqual(originalMessages);
      expect(model.doStreamCalls).toHaveLength(2);
      const partTypes = (call: (typeof model.doStreamCalls)[number]) =>
        call.prompt.flatMap((message) =>
          typeof message.content === "string"
            ? []
            : message.content.map((part) => part.type),
        );
      expect(partTypes(model.doStreamCalls[0])).toContain("reasoning");
      expect(partTypes(model.doStreamCalls[1])).toEqual([
        "text",
        "text",
        "text",
      ]);
      expect(await result.text).toBe("hi");
    },
  );

  test.each([
    thinkingSignatureRejection(),
    new Error("Invalid `data` in `redacted_thinking` block"),
    new Error(
      "This model doesn't support the reasoningContent.reasoningText.text field for assistant messages.",
    ),
  ])(
    "does not retry a replayed-reasoning rejection when there is nothing to drop: %s",
    async (error) => {
      const model = modelFor(errorChunks(error), renderableChunks());

      const { result } = await runAgentStream({
        config: { model, messages: [{ role: "user", content: "hello" }] },
      });
      await drain(result);

      expect(model.doStreamCalls).toHaveLength(1);
    },
  );

  test("replayed reasoning recovery is bounded and preserves text and tool history", async () => {
    const error = new Error("Invalid `data` in `redacted_thinking` block");
    const model = modelFor(errorChunks(error));
    const messages: ModelMessage[] = [
      { role: "user", content: "first" },
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "",
            providerOptions: { bedrock: { redactedContent: "c3ludGhldGlj" } },
          },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "checking" },
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "lookup",
            input: {},
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "lookup",
            output: { type: "text", value: "found" },
          },
        ],
      },
      { role: "user", content: "continue" },
    ];
    const { result, getCapturedStreamError } = await runAgentStream({
      config: { model, messages },
    });
    await drain(result);
    expect(model.doStreamCalls).toHaveLength(2);
    expect(model.doStreamCalls[1].prompt).toEqual(
      model.doStreamCalls[0].prompt.filter((_, index) => index !== 1),
    );
    expect(getCapturedStreamError()).toBe(error);
  });

  test.each([
    "This model doesn't support the reasoningConfig field",
    "Invalid data in content block",
    "Invalid signature in tool block",
  ])(
    "does not strip earlier reasoning for unrelated error: %s",
    async (message) => {
      const error = new Error(message);
      const model = modelFor(errorChunks(error));
      const { result, getCapturedStreamError } = await runAgentStream({
        config: {
          model,
          messages: [
            { role: "user", content: "first" },
            {
              role: "assistant",
              content: [
                { type: "reasoning", text: "thinking" },
                { type: "text", text: "answer" },
              ],
            },
            { role: "user", content: "continue" },
          ],
        },
      });
      await drain(result);
      expect(model.doStreamCalls).toHaveLength(1);
      expect(getCapturedStreamError()).toBe(error);
    },
  );

  test("does not strip-retry an unrelated provider error even with reasoningSummary set", async () => {
    const unrelatedError = new Error(
      "You exceeded your current quota, please check your plan and billing details.",
    );
    const model = modelFor(errorChunks(unrelatedError), renderableChunks());

    const { result, getCapturedStreamError } = await runAgentStream({
      config: {
        model,
        prompt: "hello",
        providerOptions: { openai: { store: false, reasoningSummary: "auto" } },
      },
    });
    await drain(result);

    expect(model.doStreamCalls).toHaveLength(1);
    expect(getCapturedStreamError()).toBe(unrelatedError);
  });

  test("retries a prompt-only run once at the model call; returns the errored result when it is rejected again", async () => {
    const contextError = new Error("maximum input length of 5 tokens");
    const model = modelFor(errorChunks(contextError));

    const { result, getCapturedStreamError } = await runAgentStream({
      config: { model, prompt: "hello" },
    });
    await drain(result);

    // The model call retries with the prompt cut down; there are no `messages`
    // for the run-level trim to work on after that.
    expect(model.doStreamCalls).toHaveLength(2);
    expect(getCapturedStreamError()).toBe(contextError);
  });

  test("getCapturedStreamError reflects only the committed attempt (discarded retry cleared)", async () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "a".repeat(400) },
      { role: "assistant", content: "b".repeat(400) },
      { role: "user", content: "c".repeat(400) },
    ];
    const model = modelFor(
      errorChunks(new Error("maximum input length of 5 tokens")),
      renderableChunks(),
    );

    const { result, getCapturedStreamError } = await runAgentStream({
      config: { model, messages },
    });
    await drain(result);

    // the discarded trim attempt errored; the committed attempt was clean, so
    // the capture must not leak the discarded attempt's error.
    expect(getCapturedStreamError()).toBeUndefined();
  });

  test("chains the injected onError to a caller-provided onError", async () => {
    const contextError = new Error("maximum input length of 5 tokens");
    const callerOnError = vi.fn();
    const model = modelFor(errorChunks(contextError));

    const { result } = await runAgentStream({
      config: { model, prompt: "hello", onError: callerOnError },
    });
    await drain(result);

    expect(callerOnError).toHaveBeenCalledWith({ error: contextError });
  });
});
