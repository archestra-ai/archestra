import type { GoogleGenAI } from "@google/genai";

/**
 * Makes the Google SDK raise a failure that Gemini reports as an event of a
 * stream it opened with HTTP 200.
 *
 * Gemini reports such a failure as the `error` object of a failed response
 * (`{"error": {"code": 503, "message": "...", "status": "UNAVAILABLE"}}`).
 * The SDK raises it as an `ApiError` with that code when it arrives as a bare
 * JSON body, and not when it arrives as a `data:` event like the chunks around
 * it: that event is parsed as a response chunk, which has no `error` member,
 * so the failure is dropped and the stream looks like an answer that stopped.
 *
 * Here an error event is handed to the SDK as the bare body it does raise.
 * The SDK has no hook for reading a stream, so this wraps the method its API
 * client reads one with. A client without that method is returned as it is.
 */
export function raiseStreamErrorEvents(client: GoogleGenAI): GoogleGenAI {
  const apiClient = (client as unknown as { apiClient?: StreamReader })
    .apiClient;
  const read = apiClient?.processStreamResponse;
  if (!apiClient || typeof read !== "function" || wrapped.has(apiClient))
    return client;
  wrapped.add(apiClient);
  apiClient.processStreamResponse = function (response) {
    return read.call(this, withBareErrorEvents(response));
  };
  return client;
}

// === Internal helpers ===

interface StreamReader {
  processStreamResponse?: (response: Response) => AsyncGenerator<unknown>;
}

const wrapped = new WeakSet<StreamReader>();

/** What ends an event, as the SDK reads a stream. */
const EVENT_END = /\r\n\r\n|\n\n|\r\r/;

/**
 * The same response, with each event written on its own and an error event
 * written as its bare JSON. Every other byte is passed on unchanged.
 */
function withBareErrorEvents(response: Response): Response {
  if (!response?.body) return response;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes, controller) {
        buffer += decoder.decode(bytes, { stream: true });
        for (;;) {
          const end = EVENT_END.exec(buffer);
          if (!end) break;
          const event = buffer.slice(0, end.index);
          buffer = buffer.slice(end.index + end[0].length);
          const error = errorEventBody(event);
          controller.enqueue(encoder.encode(error ?? event + end[0]));
        }
        // A bare error body ends with no delimiter: pass it on at once.
        if (isErrorBody(buffer)) {
          controller.enqueue(encoder.encode(buffer));
          buffer = "";
        }
      },
      flush(controller) {
        buffer += decoder.decode();
        // A stream may end on an event with no blank line after it.
        if (buffer)
          controller.enqueue(encoder.encode(errorEventBody(buffer) ?? buffer));
      },
    }),
  );
  return new Response(body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
}

/**
 * The JSON of an event whose data is an error, else undefined. An event's data
 * is its `data:` lines joined; its other lines (`event:`, `id:`, comments) are
 * not part of it.
 */
function errorEventBody(event: string): string | undefined {
  const data = event
    .split(/\r\n|\n|\r/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim())
    .join("\n");
  return data && isErrorBody(data) ? data : undefined;
}

/** Whether `text` is the JSON body of a failed response the SDK raises. */
function isErrorBody(text: string): boolean {
  if (!text.trimStart().startsWith("{")) return false;
  try {
    const error = (JSON.parse(text) as { error?: { code?: unknown } } | null)
      ?.error;
    return (
      typeof error?.code === "number" && error.code >= 400 && error.code < 600
    );
  } catch {
    return false;
  }
}
