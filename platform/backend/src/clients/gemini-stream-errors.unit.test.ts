import { ApiError, GoogleGenAI } from "@google/genai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { raiseStreamErrorEvents } from "./gemini-stream-errors";

// Stub fetch at the process boundary, so the SDK's own stream reader runs.
const fetchMock = vi.fn();

const error = {
  error: { code: 503, message: "Synthetic overload", status: "UNAVAILABLE" },
};
const chunk = (text: string) => ({
  candidates: [{ index: 0, content: { role: "model", parts: [{ text }] } }],
});
const event = (value: unknown, end = "\r\n\r\n") =>
  `data: ${JSON.stringify(value)}${end}`;

/** An HTTP 200 event stream that makes one network write per item. */
function streaming(writes: string[]) {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const write of writes) {
          controller.enqueue(encoder.encode(write));
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

/** Reads a stream to its end or its failure, through the real SDK. */
async function read(client: GoogleGenAI) {
  const texts: Array<string | undefined> = [];
  try {
    const stream = await client.models.generateContentStream({
      model: "gemini-test",
      contents: "hello",
    });
    for await (const part of stream) texts.push(part.text);
  } catch (failure) {
    return { texts, failure };
  }
  return { texts, failure: undefined };
}

const newClient = () =>
  new GoogleGenAI({
    apiKey: "test-key",
    httpOptions: { baseUrl: "https://gemini.example.test" },
  });

describe("raiseStreamErrorEvents", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
  });

  it("the SDK alone drops an error that arrives as an event", async () => {
    fetchMock.mockResolvedValue(
      streaming([event(chunk("partial")), event(error)]),
    );

    const { texts, failure } = await read(newClient());

    // The gap this module closes: the stream just ends.
    expect(failure).toBeUndefined();
    expect(texts).toEqual(["partial", undefined]);
  });

  it.each([["\r\n\r\n"], ["\n\n"]])(
    "raises an error event, after the chunks before it (events end with %j)",
    async (end) => {
      fetchMock.mockResolvedValue(
        streaming([event(chunk("partial"), end), event(error, end)]),
      );

      const { texts, failure } = await read(
        raiseStreamErrorEvents(newClient()),
      );

      expect(texts).toEqual(["partial"]);
      expect(failure).toBeInstanceOf(ApiError);
      expect((failure as ApiError).status).toBe(503);
      expect((failure as ApiError).message).toContain("Synthetic overload");
    },
  );

  it("raises an error event that shares a network write with the chunk before it", async () => {
    fetchMock.mockResolvedValue(
      streaming([event(chunk("partial")) + event(error)]),
    );

    const { texts, failure } = await read(raiseStreamErrorEvents(newClient()));

    expect(texts).toEqual(["partial"]);
    expect((failure as ApiError).status).toBe(503);
  });

  it("raises an error event split across network writes", async () => {
    const whole = event(error);
    fetchMock.mockResolvedValue(
      streaming([
        event(chunk("partial")),
        whole.slice(0, 20),
        whole.slice(20, -3),
        whole.slice(-3),
      ]),
    );

    const { texts, failure } = await read(raiseStreamErrorEvents(newClient()));

    expect(texts).toEqual(["partial"]);
    expect((failure as ApiError).status).toBe(503);
  });

  it.each([
    ["with an event name before its data", `event: error\r\n${event(error)}`],
    ["with no blank line after it", `data: ${JSON.stringify(error)}`],
    [
      "with its data on several lines",
      `data: ${JSON.stringify(error, null, 1).split("\n").join("\ndata: ")}\n\n`,
    ],
  ])("raises an error event %s", async (_name, written) => {
    fetchMock.mockResolvedValue(streaming([event(chunk("partial")), written]));

    const { texts, failure } = await read(raiseStreamErrorEvents(newClient()));

    expect(texts).toEqual(["partial"]);
    expect((failure as ApiError).status).toBe(503);
  });

  // What Vertex AI sends when a stream outlives its deadline: HTTP 200, the
  // chunks so far, then this body with no event framing.
  const vertexBody = `{\n  "error": {\n    "code": 504,\n    "message": "Deadline expired before operation could complete.",\n    "status": "DEADLINE_EXCEEDED"\n  }\n}\n`;

  it("the SDK alone loses the status of a bare body that shares a network write with a chunk", async () => {
    fetchMock.mockResolvedValue(
      streaming([event(chunk("partial")) + vertexBody]),
    );

    const { texts, failure } = await read(newClient());

    // It fails on the bytes it cannot place, with nothing of the error in it.
    expect(texts).toEqual(["partial"]);
    expect(failure).not.toBeInstanceOf(ApiError);
    expect(String(failure)).not.toContain("Deadline expired");
  });

  it.each([
    ["in a network write of its own", [event(chunk("partial")), vertexBody]],
    ["sharing a network write", [event(chunk("partial")) + vertexBody]],
    [
      "split across network writes",
      [
        event(chunk("partial")) + vertexBody.slice(0, 30),
        vertexBody.slice(30, 90),
        vertexBody.slice(90),
      ],
    ],
  ])(
    "raises the bare body Vertex AI ends a failed stream with, %s",
    async (_name, writes) => {
      fetchMock.mockResolvedValue(streaming(writes));

      const { texts, failure } = await read(
        raiseStreamErrorEvents(newClient()),
      );

      expect(texts).toEqual(["partial"]);
      expect((failure as ApiError).status).toBe(504);
      expect((failure as ApiError).message).toContain("Deadline expired");
    },
  );

  it("still raises an error that arrives as a bare body", async () => {
    fetchMock.mockResolvedValue(
      streaming([event(chunk("partial")), JSON.stringify(error)]),
    );

    const { texts, failure } = await read(raiseStreamErrorEvents(newClient()));

    expect(texts).toEqual(["partial"]);
    expect((failure as ApiError).status).toBe(503);
  });

  it("passes a healthy stream on, whatever the network writes look like", async () => {
    const body =
      event(chunk("one")) + event(chunk("two"), "\n\n") + event(chunk("three"));
    fetchMock.mockResolvedValue(
      streaming([body.slice(0, 15), body.slice(15, 140), body.slice(140)]),
    );

    const { texts, failure } = await read(raiseStreamErrorEvents(newClient()));

    expect(failure).toBeUndefined();
    expect(texts).toEqual(["one", "two", "three"]);
  });

  it("leaves a chunk whose text mentions an error alone", async () => {
    fetchMock.mockResolvedValue(
      streaming([event(chunk('{"error":{"code":503}}'))]),
    );

    const { texts, failure } = await read(raiseStreamErrorEvents(newClient()));

    expect(failure).toBeUndefined();
    expect(texts).toEqual(['{"error":{"code":503}}']);
  });
});
