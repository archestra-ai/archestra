import { describe, expect, test } from "vitest";
import {
  ChatCompletionRequestSchema,
  ChatCompletionResponseSchema,
  ResponsesCompactRequestSchema,
  ResponsesRequestSchema,
} from "./api";

describe("ChatCompletionRequestSchema", () => {
  test.each([
    { type: "text" },
    { type: "json_object" },
    {
      type: "json_schema",
      json_schema: {
        name: "nested_result",
        description: "Preserve all JSON Schema keywords",
        strict: true,
        schema: {
          type: "object",
          $defs: { value: { type: "string", enum: ["ready"] } },
          properties: { status: { $ref: "#/$defs/value" } },
          required: ["status"],
          additionalProperties: false,
        },
      },
    },
  ])(
    "preserves response_format $type through chat validation",
    (responseFormat) => {
      const parsed = ChatCompletionRequestSchema.parse({
        model: "structured-model",
        messages: [{ role: "user", content: "Reply OK." }],
        response_format: responseFormat,
        arbitrary_field: "must still be stripped",
      });
      expect(parsed).toMatchObject({ response_format: responseFormat });
      expect(parsed).not.toHaveProperty("arbitrary_field");
    },
  );

  test.each([
    { type: "unsupported" },
    { type: "json_schema" },
    { type: "json_schema", json_schema: { schema: {} } },
    { type: "json_schema", json_schema: { name: "result", schema: "bad" } },
    { type: "json_schema", json_schema: { name: "result", strict: "true" } },
  ])("rejects malformed response_format %j", (responseFormat) => {
    expect(
      ChatCompletionRequestSchema.safeParse({
        model: "structured-model",
        messages: [{ role: "user", content: "Reply OK." }],
        response_format: responseFormat,
      }).success,
    ).toBe(false);
  });

  test.each(["none", "max"])(
    "keeps reasoning_effort %s and max_completion_tokens through validation",
    (effort) => {
      // Fastify's zod validator replaces the body with the parsed value, so a
      // stripped field never reaches the adapter. These two carried the dual
      // LLM guardrail's reasoning-off knob and its output cap on reasoning
      // models — both were silently dropped before this pin.
      const result = ChatCompletionRequestSchema.safeParse({
        model: "gpt-5.2",
        messages: [{ role: "user", content: "hi" }],
        reasoning_effort: effort,
        max_completion_tokens: 2048,
      });
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({
        reasoning_effort: effort,
        max_completion_tokens: 2048,
      });
    },
  );

  test("keeps user and stream_options through validation (Cursor session grouping)", () => {
    // Cursor stamps a stable `user` id on every BYOK request; session
    // extraction reads it as the openai_user session signal, so stripping it
    // here silently un-groups every Cursor session.
    const result = ChatCompletionRequestSchema.safeParse({
      model: "gpt-5-mini",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      stream_options: { include_usage: true },
      user: "ff9d1da0167751c3",
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      user: "ff9d1da0167751c3",
      stream_options: { include_usage: true },
    });
  });

  test("accepts a flat Responses-style custom tool (Cursor's ApplyPatch)", () => {
    // Cursor's BYOK chat-completions requests carry a custom tool in the flat
    // Responses-API shape — name/format at the top level and grammar fields
    // inlined — instead of Chat Completions' nested `custom` wrapper. OpenAI
    // accepts it, so the proxy must not 400 it (was: "body/tools/N Invalid
    // input" on every Cursor request).
    const result = ChatCompletionRequestSchema.safeParse({
      model: "gpt-5-mini",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          type: "function",
          function: { name: "Read", parameters: { type: "object" } },
        },
        {
          type: "custom",
          name: "ApplyPatch",
          description: "Use this tool to edit files.",
          format: {
            type: "grammar",
            definition: "start: begin_patch hunk end_patch",
            syntax: "lark",
          },
        },
      ],
    });
    expect(result.success).toBe(true);
    expect(result.data?.tools?.[1]).toMatchObject({
      type: "custom",
      name: "ApplyPatch",
      format: { syntax: "lark" },
    });
  });

  test("rejects an unknown reasoning_effort value", () => {
    const result = ChatCompletionRequestSchema.safeParse({
      model: "gpt-5.2",
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: "turbo",
    });
    expect(result.success).toBe(false);
  });
});

describe("ChatCompletionResponseSchema", () => {
  test("accepts a choice that omits index (nonconforming upstreams)", () => {
    // Some OpenAI-compatible upstreams omit `index` on choices; the response
    // schema must not fail serialization (500) on it.
    const result = ChatCompletionResponseSchema.safeParse({
      id: "chatcmpl-1",
      choices: [
        {
          finish_reason: "stop",
          logprobs: null,
          message: { content: "hi", role: "assistant" },
        },
      ],
      created: 1700000000,
      model: "some-model",
      object: "chat.completion",
    });
    expect(result.success).toBe(true);
  });

  test("accepts a tool-call choice that omits message.content", () => {
    // Tool-call-only replies often omit `content` entirely; requiring the key
    // fails Fastify response serialization (500).
    const result = ChatCompletionResponseSchema.safeParse({
      id: "chatcmpl-2",
      choices: [
        {
          finish_reason: "tool_calls",
          index: 0,
          logprobs: null,
          message: {
            role: "assistant",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "search", arguments: "{}" },
              },
            ],
          },
        },
      ],
      created: 1700000000,
      model: "some-model",
      object: "chat.completion",
    });
    expect(result.success).toBe(true);
  });

  test("accepts an unknown finish_reason string", () => {
    const result = ChatCompletionResponseSchema.safeParse({
      id: "chatcmpl-3",
      choices: [
        {
          finish_reason: "weird_provider_reason",
          index: 0,
          logprobs: null,
          message: { content: "hi", role: "assistant" },
        },
      ],
      created: 1700000000,
      model: "some-model",
      object: "chat.completion",
    });
    expect(result.success).toBe(true);
  });
});

describe("ResponsesRequestSchema", () => {
  test.each(["function_call_output", "custom_tool_call_output"])(
    "rejects %s without a usable call_id",
    (type) => {
      for (const callId of [undefined, null, 42, ""]) {
        for (const schema of [
          ResponsesRequestSchema,
          ResponsesCompactRequestSchema,
        ]) {
          const result = schema.safeParse({
            model: "gpt-5.5",
            input: [{ type, call_id: callId, output: "Synthetic tool output" }],
          });
          expect(result.success).toBe(false);
          if (!result.success) {
            expect(result.error.issues).toContainEqual(
              expect.objectContaining({ path: ["input", 0, "call_id"] }),
            );
          }
        }
      }
    },
  );

  test.each(["function_call_output", "custom_tool_call_output"])(
    "preserves %s with a valid call_id and structured output",
    (type) => {
      const request = {
        model: "gpt-5.5",
        input: [
          {
            type,
            call_id: "call_synthetic",
            output: [{ type: "input_text", text: "Synthetic tool output" }],
          },
        ],
      };
      expect(ResponsesRequestSchema.parse(request)).toEqual(request);
      expect(ResponsesCompactRequestSchema.parse(request)).toEqual(request);
    },
  );

  test("accepts easy-input message items that omit a top-level type", () => {
    const result = ResponsesRequestSchema.safeParse({
      model: "gpt-5.5-pro",
      input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
    });
    expect(result.success).toBe(true);
  });

  test("still accepts typed input items (function calls)", () => {
    const result = ResponsesRequestSchema.safeParse({
      model: "gpt-5.5-pro",
      input: [
        { type: "function_call", call_id: "c1", name: "f", arguments: "{}" },
      ],
    });
    expect(result.success).toBe(true);
  });
});
