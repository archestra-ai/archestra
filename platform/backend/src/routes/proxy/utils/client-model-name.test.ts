import { describe, expect, test } from "vitest";
import {
  withClientModelName,
  withClientModelNameInSse,
} from "./client-model-name";

const POOL = "acme/coder";

describe("withClientModelName", () => {
  test("renames an OpenAI chat completion's model", () => {
    const response = { id: "c1", model: "gpt-5-2025-08-07", choices: [] };
    expect(withClientModelName(response, POOL)).toEqual({
      id: "c1",
      model: POOL,
      choices: [],
    });
    expect(response.model).toBe("gpt-5-2025-08-07");
  });

  test("renames Gemini's modelVersion", () => {
    expect(
      withClientModelName({ modelVersion: "gemini-2.5-flash" }, POOL),
    ).toEqual({ modelVersion: POOL });
  });

  test("renames the model inside Anthropic and Responses stream envelopes", () => {
    expect(
      withClientModelName(
        { type: "message_start", message: { id: "m", model: "claude-x" } },
        POOL,
      ),
    ).toEqual({ type: "message_start", message: { id: "m", model: POOL } });
    expect(
      withClientModelName(
        { type: "response.created", response: { model: "gpt-5" } },
        POOL,
      ),
    ).toEqual({ type: "response.created", response: { model: POOL } });
  });

  test("returns the same object when there is nothing to rename", () => {
    const chunk = { type: "content_block_delta", delta: { text: "hi" } };
    expect(withClientModelName(chunk, POOL)).toBe(chunk);
    const named = { model: POOL };
    expect(withClientModelName(named, POOL)).toBe(named);
  });

  test("passes non-objects through", () => {
    expect(withClientModelName(null, POOL)).toBeNull();
    expect(withClientModelName("text", POOL)).toBe("text");
    expect(withClientModelName([{ model: "x" }], POOL)).toEqual([
      { model: "x" },
    ]);
  });
});

describe("withClientModelNameInSse", () => {
  test("rewrites data lines and keeps event lines and terminators", () => {
    const frame = [
      "event: message_start",
      'data: {"type":"message_start","message":{"model":"claude-x"}}',
      "",
      "",
    ].join("\n");
    expect(withClientModelNameInSse(frame, POOL)).toBe(
      [
        "event: message_start",
        `data: {"type":"message_start","message":{"model":"${POOL}"}}`,
        "",
        "",
      ].join("\n"),
    );
  });

  test("rewrites OpenAI chunks and leaves [DONE] alone", () => {
    const frame =
      'data: {"id":"c","model":"gpt-5","choices":[]}\n\ndata: [DONE]\n\n';
    expect(withClientModelNameInSse(frame, POOL)).toBe(
      `data: {"id":"c","model":"${POOL}","choices":[]}\n\ndata: [DONE]\n\n`,
    );
  });

  test("leaves frames without a model, or that aren't whole JSON, unchanged", () => {
    const delta = 'data: {"type":"content_block_delta"}\n\n';
    expect(withClientModelNameInSse(delta, POOL)).toBe(delta);
    const partial = 'data: {"model":"gpt-5","choi';
    expect(withClientModelNameInSse(partial, POOL)).toBe(partial);
  });
});
