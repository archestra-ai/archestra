import { simulateReadableStream, streamText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, test } from "vitest";
import { withContextOverflowRetry } from "./context-overflow-retry";

type StreamResult = Awaited<ReturnType<MockLanguageModelV3["doStream"]>>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;

const VLLM_REJECTION =
  "This model's maximum context length is 100 tokens. However, you requested 20 output tokens and your prompt contains at least 81 input tokens, for a total of at least 101 tokens.";

const textParts = (text: string): StreamPart[] => [
  { type: "stream-start", warnings: [] },
  { type: "text-start", id: "t1" },
  { type: "text-delta", id: "t1", delta: text },
  { type: "text-end", id: "t1" },
  {
    type: "finish",
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: {
        total: 1,
        noCache: 1,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: { total: 1, text: 1, reasoning: undefined },
    },
  },
];

const errorParts = (error: unknown): StreamPart[] => [
  { type: "stream-start", warnings: [] },
  { type: "error", error },
];

// Each call takes the next outcome: stream parts, or an error to throw.
function modelFor(...outcomes: Array<StreamPart[] | Error>) {
  let call = 0;
  return new MockLanguageModelV3({
    doStream: async () => {
      const outcome = outcomes[Math.min(call, outcomes.length - 1)];
      call++;
      if (outcome instanceof Error) throw outcome;
      return { stream: simulateReadableStream({ chunks: outcome }) };
    },
  });
}

async function run(model: MockLanguageModelV3, userText: string) {
  const errors: unknown[] = [];
  const result = streamText({
    model: withContextOverflowRetry(model),
    system: "You are a helpful agent.",
    messages: [
      { role: "user", content: "first question" },
      { role: "assistant", content: "x".repeat(2000) },
      { role: "user", content: userText },
    ],
    maxRetries: 0,
    onError: ({ error }) => {
      errors.push(error);
    },
  });
  let text = "";
  for await (const delta of result.textStream) text += delta;
  return { text, errors };
}

const promptText = (model: MockLanguageModelV3, call: number) =>
  JSON.stringify(model.doStreamCalls[call].prompt);

describe("withContextOverflowRetry", () => {
  test("passes a successful call through untouched", async () => {
    const model = modelFor(textParts("hello"));

    const { text, errors } = await run(model, "second question");

    expect(text).toBe("hello");
    expect(errors).toEqual([]);
    expect(model.doStreamCalls).toHaveLength(1);
  });

  test("retries a thrown context-length rejection with a trimmed prompt that keeps the instructions", async () => {
    const model = modelFor(new Error(VLLM_REJECTION), textParts("recovered"));

    const { text, errors } = await run(model, "second question");

    expect(text).toBe("recovered");
    expect(errors).toEqual([]);
    expect(model.doStreamCalls).toHaveLength(2);
    expect(promptText(model, 1).length).toBeLessThan(
      promptText(model, 0).length,
    );
    expect(model.doStreamCalls[1].prompt[0]).toEqual(
      model.doStreamCalls[0].prompt[0],
    );
    expect(promptText(model, 1)).toContain("second question");
  });

  test("retries a rejection that arrives as the stream's first part", async () => {
    const model = modelFor(
      errorParts(new Error(VLLM_REJECTION)),
      textParts("recovered"),
    );

    const { text, errors } = await run(model, "second question");

    expect(text).toBe("recovered");
    expect(errors).toEqual([]);
    expect(model.doStreamCalls).toHaveLength(2);
  });

  test("trims a second time when the provider reported only a floor for the request's size", async () => {
    const model = modelFor(
      new Error(VLLM_REJECTION),
      new Error(VLLM_REJECTION),
      textParts("recovered"),
    );

    const { text } = await run(model, "y".repeat(2000));

    expect(text).toBe("recovered");
    expect(model.doStreamCalls).toHaveLength(3);
    expect(promptText(model, 2).length).toBeLessThan(
      promptText(model, 1).length,
    );
  });

  test("surfaces the rejection once its retries are spent", async () => {
    const rejection = new Error(VLLM_REJECTION);
    const model = modelFor(rejection);

    const { errors } = await run(model, "y".repeat(2000));

    expect(model.doStreamCalls).toHaveLength(3);
    expect(errors).toEqual([rejection]);
  });

  test("does not retry an unrelated error", async () => {
    const failure = new Error("upstream unavailable");
    const model = modelFor(failure);

    const { errors } = await run(model, "second question");

    expect(model.doStreamCalls).toHaveLength(1);
    expect(errors).toEqual([failure]);
  });
});
