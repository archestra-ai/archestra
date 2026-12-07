/**
 * Contract under test — a processed request stored as a marker rebuilds, on
 * read, exactly the JSON a full copy would have stored; a marker is only
 * written when it does.
 */
import { describe, expect, test } from "vitest";
import {
  restoreProcessedRequest,
  storeProcessedRequestCompactly,
} from "./processed-request-storage";

const tools = Array.from({ length: 40 }, (_, index) => ({
  name: `tool_${index}`,
  description: `Does thing number ${index}, described at some length`,
  input_schema: { type: "object", properties: { n: { type: "number" } } },
}));
const messages = Array.from({ length: 30 }, (_, index) => ({
  role: index % 2 === 0 ? "user" : "assistant",
  content: [{ type: "text", text: `message ${index} `.repeat(20) }],
}));
const request = {
  model: "claude-sonnet-5",
  max_tokens: 4096,
  system: "You are helpful.",
  tools,
  messages,
  metadata: { user_id: "u1" },
};

/** Store the row, put it through JSON as the database does, read it back. */
function storeAndRead(processed: unknown) {
  const row = { request, processedRequest: processed };
  storeProcessedRequestCompactly(row);
  const stored = row.processedRequest;
  const read = restoreProcessedRequest(JSON.parse(JSON.stringify(row)));
  return { stored, read: read.processedRequest };
}

const asStored = (value: unknown) => JSON.parse(JSON.stringify(value));

describe("processed request storage", () => {
  test("an unchanged request is stored as the same-as-request marker", () => {
    const { stored, read } = storeAndRead(structuredClone(request));
    expect(stored).toEqual({ __sameAsRequest: true });
    expect(read).toEqual(asStored(request));
  });

  test.each([
    ["a swapped model", { ...request, model: "claude-haiku-5" }],
    [
      "an injected system message",
      {
        ...request,
        messages: [{ role: "system", content: "contract" }, ...messages],
      },
    ],
    [
      "a filtered tool",
      { ...request, tools: tools.filter((tool) => tool.name !== "tool_17") },
    ],
    [
      "an edited message",
      {
        ...request,
        messages: messages.map((message, index) =>
          index === 12
            ? { ...message, content: [{ type: "text", text: "redacted" }] }
            : message,
        ),
      },
    ],
    [
      "a removed and an added field",
      (() => {
        const { metadata: _, ...rest } = request;
        return { ...rest, store: false };
      })(),
    ],
  ])("%s is stored as a patch that rebuilds it", (_, processed) => {
    const { stored, read } = storeAndRead(processed);
    expect(Object.keys(stored as object)).toEqual(["__diffFromRequest"]);
    expect(JSON.stringify(stored).length).toBeLessThan(
      JSON.stringify(processed).length / 2,
    );
    expect(read).toEqual(asStored(processed));
  });

  test("a mostly different request keeps its full copy", () => {
    const processed = {
      model: "other",
      messages: [{ role: "user", content: "hi" }],
    };
    const { stored, read } = storeAndRead(processed);
    expect(stored).toBe(processed);
    expect(read).toEqual(processed);
  });

  test("values JSON drops or turns into null rebuild as JSON stores them", () => {
    const processed = {
      ...request,
      model: "claude-haiku-5",
      temperature: undefined,
      stop: ["a", undefined, "b"],
    };
    const { stored, read } = storeAndRead(processed);
    expect(Object.keys(stored as object)).toEqual(["__diffFromRequest"]);
    expect(read).toEqual(asStored(processed));
  });

  test("a request that was never forwarded keeps NULL", () => {
    expect(storeAndRead(null)).toEqual({ stored: null, read: null });
  });

  test("raw SQL rows (snake_case) are stored and rebuilt too", () => {
    const processed = { ...request, model: "claude-haiku-5" };
    const row = { request, processed_request: processed };
    storeProcessedRequestCompactly(row);
    expect(Object.keys(row.processed_request)).toEqual(["__diffFromRequest"]);
    const read = restoreProcessedRequest(JSON.parse(JSON.stringify(row)));
    expect(read.processed_request).toEqual(asStored(processed));
  });

  test("a marker read without its request, or with one it no longer fits, gives NULL", () => {
    const row = {
      request,
      processedRequest: { ...request, tools: tools.slice(1) },
    };
    storeProcessedRequestCompactly(row);
    const stored = asStored(row);

    expect(
      restoreProcessedRequest({ processedRequest: stored.processedRequest })
        .processedRequest,
    ).toBeNull();
    expect(
      restoreProcessedRequest({
        request: "no longer an object",
        processedRequest: stored.processedRequest,
      }).processedRequest,
    ).toBeNull();
  });
});
