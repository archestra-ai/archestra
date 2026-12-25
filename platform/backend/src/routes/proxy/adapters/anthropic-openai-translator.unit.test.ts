import { describe, expect, test } from "vitest";
import type { OpenAi } from "@/types";
import {
  mapStopReason,
  openaiToAnthropic,
} from "./anthropic-openai-translator";

type OpenAiRequest = OpenAi.Types.ChatCompletionsRequest;

function req(overrides: Partial<OpenAiRequest> = {}): OpenAiRequest {
  return {
    model: "claude-sonnet-4-6",
    messages: [{ role: "user", content: "hello" }],
    ...overrides,
  } as OpenAiRequest;
}

describe("openaiToAnthropic — output cap", () => {
  test("a client cap under either OpenAI name reaches Anthropic unchanged", () => {
    expect(
      openaiToAnthropic(req({ max_tokens: 1_234 })).anthropicBody.max_tokens,
    ).toBe(1_234);
    expect(
      openaiToAnthropic(req({ max_completion_tokens: 2_345 })).anthropicBody
        .max_tokens,
    ).toBe(2_345);
  });
});

describe("openaiToAnthropic — multimodal user content", () => {
  test("forwards a base64 image as an image block instead of dropping it", () => {
    const request = req({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "describe this" },
            {
              type: "image_url",
              image_url: { url: "data:image/jpeg;base64,AAAABBBB" },
            },
          ],
        },
      ],
      // oxlint-disable-next-line typescript/no-explicit-any -- minimal multimodal message
    } as any);

    const { anthropicBody } = openaiToAnthropic(request);

    expect(anthropicBody.messages[0].content).toEqual([
      { type: "text", text: "describe this" },
      {
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: "AAAABBBB" },
      },
    ]);
  });

  test("forwards an http image URL as a url source block", () => {
    const request = req({
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: "https://example.com/cat.png" },
            },
          ],
        },
      ],
      // oxlint-disable-next-line typescript/no-explicit-any -- minimal multimodal message
    } as any);

    const { anthropicBody } = openaiToAnthropic(request);

    expect(anthropicBody.messages[0].content).toEqual([
      {
        type: "image",
        source: { type: "url", url: "https://example.com/cat.png" },
      },
    ]);
  });

  test("forwards a base64 PDF file as a document block", () => {
    const request = req({
      messages: [
        {
          role: "user",
          content: [
            {
              type: "file",
              file: {
                filename: "report.pdf",
                file_data: "data:application/pdf;base64,JVBERi0=",
              },
            },
          ],
        },
      ],
      // oxlint-disable-next-line typescript/no-explicit-any -- minimal multimodal message
    } as any);

    const { anthropicBody } = openaiToAnthropic(request);

    expect(anthropicBody.messages[0].content).toEqual([
      {
        type: "document",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: "JVBERi0=",
        },
      },
    ]);
  });

  test("still passes a plain string user message through unchanged", () => {
    const { anthropicBody } = openaiToAnthropic(req());
    expect(anthropicBody.messages[0].content).toBe("hello");
  });

  test("forwards images inside a tool result as image blocks", () => {
    const request = req({
      messages: [
        { role: "user", content: "go" },
        {
          role: "tool",
          tool_call_id: "call_1",
          content: [
            { type: "text", text: "here is the chart" },
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,Q0hBUlQ=" },
            },
          ],
        },
      ],
      // oxlint-disable-next-line typescript/no-explicit-any -- minimal tool-result message
    } as any);

    const { anthropicBody } = openaiToAnthropic(request);
    // messages[0] is the user turn; messages[1] carries the tool_result.
    expect(anthropicBody.messages[1].content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "call_1",
        content: [
          { type: "text", text: "here is the chart" },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "Q0hBUlQ=",
            },
          },
        ],
      },
    ]);
  });

  test("falls back to text for a tool result with no convertible media", () => {
    const request = req({
      messages: [
        { role: "user", content: "go" },
        { role: "tool", tool_call_id: "call_1", content: "plain result" },
      ],
      // oxlint-disable-next-line typescript/no-explicit-any -- minimal tool-result message
    } as any);

    const { anthropicBody } = openaiToAnthropic(request);
    expect(anthropicBody.messages[1].content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "call_1",
        content: "plain result",
      },
    ]);
  });
});

test("rejects provider file references instead of dropping them on Anthropic fallback", () => {
  expect(() =>
    openaiToAnthropic({
      model: "pool",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Read this" },
            { type: "file", file: { file_id: "file-source-provider" } },
          ],
        },
      ],
    } as unknown as Parameters<typeof openaiToAnthropic>[0]),
  ).toThrow("inline file data");
});

describe("mapStopReason", () => {
  test("maps Anthropic stop reasons to OpenAI finish reasons", () => {
    expect(mapStopReason("end_turn")).toBe("stop");
    expect(mapStopReason("stop_sequence")).toBe("stop");
    expect(mapStopReason("max_tokens")).toBe("length");
    expect(mapStopReason("tool_use")).toBe("tool_calls");
  });

  test("reports a refusal as content_filter instead of a normal stop", () => {
    expect(mapStopReason("refusal")).toBe("content_filter");
  });

  test("reports an exhausted context window as length instead of a normal stop", () => {
    expect(mapStopReason("model_context_window_exceeded")).toBe("length");
  });
});
