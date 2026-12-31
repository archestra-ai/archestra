import { EventStreamCodec } from "@smithy/eventstream-codec";
import { fromUtf8, toUtf8 } from "@smithy/util-utf8";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BedrockClient } from "./bedrock-client";

// Stub fetch at the process boundary (no module mocks) so this file stays in
// the fast "clean" vitest project. Re-applied per test because unstubGlobals
// auto-reverts after each test.
const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

function makeClient() {
  return new BedrockClient({
    baseUrl: "https://bedrock.example.com",
    region: "us-east-1",
    // apiKey path skips SigV4 signing: signedFetch just sets a Bearer header.
    apiKey: "test-key",
  });
}

type ThrownError = Error & { statusCode?: number; responseBody?: string };

async function catchError(promise: Promise<unknown>): Promise<ThrownError> {
  return promise.then(
    () => {
      throw new Error("expected the request to reject");
    },
    (e) => e as ThrownError,
  );
}

describe("BedrockClient non-OK error messages", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
  });

  describe("converse", () => {
    it("does not surface an opaque `{}` when the error body is a message-less JSON object", async () => {
      fetchMock.mockResolvedValue(new Response("{}", { status: 400 }));

      const err = await catchError(makeClient().converse("model", {}));

      // The regression: `{}` used to become the Error message verbatim.
      expect(err.message).toBe("Bedrock API error: 400");
      expect(err.message).not.toBe("{}");
      // The raw body is still preserved for callers that want it.
      expect(err.statusCode).toBe(400);
      expect(err.responseBody).toBe("{}");
    });

    it("falls back to the status when the error body is empty", async () => {
      fetchMock.mockResolvedValue(new Response("", { status: 502 }));

      const err = await catchError(makeClient().converse("model", {}));

      expect(err.message).toBe("Bedrock API error: 502");
    });

    it("includes the embedded AWS message when present", async () => {
      fetchMock.mockResolvedValue(
        new Response(
          JSON.stringify({
            message: "prompt is too long",
            __type: "ValidationException",
          }),
          { status: 400 },
        ),
      );

      const err = await catchError(makeClient().converse("model", {}));

      expect(err.message).toBe("Bedrock API error (400): prompt is too long");
    });

    it("preserves the token counts in a relayed over-length rejection", async () => {
      // Claude's own message reaches us verbatim inside AWS's, and the numbers
      // in it are what lets the chat retry resize itself instead of failing the
      // turn (parsed by parseContextLengthError in routes/chat/context-trimming).
      fetchMock.mockResolvedValue(
        new Response(
          JSON.stringify({
            message:
              "The model returned the following errors: prompt is too long: 1000034 tokens > 1000000 maximum",
            __type: "ValidationException",
          }),
          { status: 400 },
        ),
      );

      const err = await catchError(makeClient().converse("model", {}));

      expect(err.message).toBe(
        "Bedrock API error (400): The model returned the following errors: prompt is too long: 1000034 tokens > 1000000 maximum",
      );
    });

    it("uses a non-JSON body verbatim as the detail", async () => {
      fetchMock.mockResolvedValue(
        new Response("Rate exceeded", { status: 429 }),
      );

      const err = await catchError(makeClient().converse("model", {}));

      expect(err.message).toBe("Bedrock API error (429): Rate exceeded");
    });
  });

  describe("converseStream", () => {
    it("does not surface an opaque `{}` when the error body is a message-less JSON object", async () => {
      fetchMock.mockResolvedValue(new Response("{}", { status: 500 }));

      const err = await catchError(makeClient().converseStream("model", {}));

      expect(err.message).toBe("Bedrock API error: 500");
      expect(err.message).not.toBe("{}");
      expect(err.statusCode).toBe(500);
    });

    it("falls back to the __type when the body has no message field", async () => {
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify({ __type: "ThrottlingException" }), {
          status: 429,
        }),
      );

      const err = await catchError(makeClient().converseStream("model", {}));

      expect(err.message).toBe("Bedrock API error (429): ThrottlingException");
    });
  });
});

describe("BedrockClient failures inside a stream", () => {
  const codec = new EventStreamCodec(toUtf8, fromUtf8);
  const message = (headers: Record<string, string>, body: unknown = {}) =>
    codec.encode({
      headers: Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [
          name,
          { type: "string" as const, value },
        ]),
      ),
      body: fromUtf8(JSON.stringify(body)),
    });
  const event = (type: string, body: unknown) =>
    message(
      {
        ":event-type": type,
        ":content-type": "application/json",
        ":message-type": "event",
      },
      body,
    );
  /** A modeled exception: named by its header, the exception as the body. */
  const exception = (type: string, body: unknown) =>
    message(
      {
        ":exception-type": type,
        ":content-type": "application/json",
        ":message-type": "exception",
      },
      body,
    );
  const chunk = (anthropicEvent: unknown) =>
    event("chunk", {
      bytes: Buffer.from(JSON.stringify(anthropicEvent)).toString("base64"),
    });
  /** The stream body, cut at `splitAt` so a message spans two reads. */
  const streaming = (frames: Uint8Array[], splitAt?: number) => {
    const bytes = Buffer.concat(frames);
    const parts =
      splitAt === undefined
        ? [bytes]
        : [bytes.subarray(0, splitAt), bytes.subarray(splitAt)];
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const part of parts) controller.enqueue(new Uint8Array(part));
          controller.close();
        },
      }),
      { status: 200 },
    );
  };
  /** Reads a stream to its end or its failure. */
  const read = async (stream: AsyncIterable<unknown>) => {
    const events: unknown[] = [];
    try {
      for await (const item of stream) events.push(item);
    } catch (error) {
      return {
        events,
        error: error as Error & { error?: unknown; statusCode?: number },
      };
    }
    return { events, error: undefined };
  };
  const messageStart = event("messageStart", { role: "assistant" });
  const textDelta = event("contentBlockDelta", {
    contentBlockIndex: 0,
    delta: { text: "partial" },
  });

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
  });

  it.each([
    ["throttlingException", 429],
    ["modelStreamErrorException", 502],
    ["internalServerException", 500],
    ["serviceUnavailableException", 503],
    ["validationException", 400],
  ])(
    "converseStream raises %s after the events before it, as a %i",
    async (type, statusCode) => {
      fetchMock.mockResolvedValue(
        streaming([
          messageStart,
          textDelta,
          exception(type, { message: "Synthetic failure" }),
          // Bedrock ends the stream at an exception; nothing after it is read.
          event("messageStop", { stopReason: "end_turn" }),
        ]),
      );

      const { events, error } = await read(
        await makeClient().converseStream("model", {}),
      );

      expect(events).toMatchObject([
        { messageStart: { role: "assistant" } },
        { contentBlockDelta: { delta: { text: "partial" } } },
      ]);
      expect(error?.message).toBe(
        `Bedrock converse stream error (${type}): Synthetic failure`,
      );
      // The status AWS documents for the exception (502 for a broken model
      // stream), and the exception as the provider's error payload.
      expect(error?.statusCode).toBe(statusCode);
      expect(error?.error).toEqual({ type, message: error?.message });
    },
  );

  it("converseStream gives an exception it does not know no status", async () => {
    fetchMock.mockResolvedValue(
      streaming([exception("somethingNewException", { message: "New" })]),
    );

    const { error } = await read(
      await makeClient().converseStream("model", {}),
    );

    expect(error?.message).toBe(
      "Bedrock converse stream error (somethingNewException): New",
    );
    expect(error).not.toHaveProperty("statusCode");
  });

  it("converseStream raises an exception whose message spans two reads", async () => {
    fetchMock.mockResolvedValue(
      streaming(
        [messageStart, exception("throttlingException", { message: "Slow" })],
        messageStart.length + 20,
      ),
    );

    const { events, error } = await read(
      await makeClient().converseStream("model", {}),
    );

    expect(events).toHaveLength(1);
    expect(error?.error).toMatchObject({ type: "throttlingException" });
  });

  it("converseStream names an exception that has no message by its type alone", async () => {
    fetchMock.mockResolvedValue(
      streaming([exception("internalServerException", {})]),
    );

    const { error } = await read(
      await makeClient().converseStream("model", {}),
    );

    expect(error?.message).toBe(
      "Bedrock converse stream error (internalServerException)",
    );
  });

  it("converseStream raises an unmodeled error from its headers", async () => {
    fetchMock.mockResolvedValue(
      streaming([
        messageStart,
        message({
          ":message-type": "error",
          ":error-code": "InternalError",
          ":error-message": "An internal server error occurred.",
        }),
      ]),
    );

    const { events, error } = await read(
      await makeClient().converseStream("model", {}),
    );

    expect(events).toHaveLength(1);
    expect(error?.message).toBe(
      "Bedrock converse stream error (InternalError): An internal server error occurred.",
    );
    expect(error?.statusCode).toBe(500);
    expect(error?.error).toMatchObject({ type: "InternalError" });
  });

  it("converseStream reads a healthy stream to its end, padding removed", async () => {
    fetchMock.mockResolvedValue(
      streaming([
        messageStart,
        event("contentBlockDelta", {
          contentBlockIndex: 0,
          delta: { text: "whole" },
          p: "abcdef",
        }),
        event("contentBlockStop", { contentBlockIndex: 0 }),
        event("messageStop", { stopReason: "end_turn" }),
        event("metadata", { usage: { inputTokens: 1, outputTokens: 1 } }),
      ]),
    );

    const { events, error } = await read(
      await makeClient().converseStream("model", {}),
    );

    expect(error).toBeUndefined();
    expect(events.map((item) => Object.keys(item as object)[0])).toEqual([
      "messageStart",
      "contentBlockDelta",
      "contentBlockStop",
      "messageStop",
      "metadata",
    ]);
    expect(events[1]).toMatchObject({
      contentBlockDelta: { contentBlockIndex: 0, delta: { text: "whole" } },
    });
    expect(events[1]).not.toHaveProperty("contentBlockDelta.p");
  });

  it("invokeStream raises an exception after the events before it", async () => {
    fetchMock.mockResolvedValue(
      streaming([
        chunk({ type: "ping" }),
        exception("modelTimeoutException", { message: "Too slow" }),
      ]),
    );

    const { events, error } = await read(
      await makeClient().invokeStream("model", {}),
    );

    expect(events).toEqual([{ type: "ping" }]);
    expect(error?.message).toBe(
      "Bedrock invoke stream error (modelTimeoutException): Too slow",
    );
    expect(error?.statusCode).toBe(408);
    expect(error?.error).toEqual({
      type: "modelTimeoutException",
      message: error?.message,
    });
  });
});
