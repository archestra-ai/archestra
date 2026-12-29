import { describe, expect, test } from "vitest";
import type { OpenAi } from "@/types";
import {
  converseResponseToOpenai,
  createConverseToOpenaiSseEncoder,
  openaiToConverse,
} from "./bedrock-openai-translator";
import {
  chatCompletionToResponses,
  responsesToOpenaiChat,
} from "./openai-responses-translator";
import { fromResponsesUsage, type toResponsesUsage } from "./responses-usage";

const model = "us.anthropic.claude-sonnet-4-6";
const marker = { type: "ephemeral" };
const checkpoint = { cachePoint: { type: "default" } };
const ctx = {
  chatcmplId: "chatcmpl_test",
  createdUnix: 1,
  requestedModel: model,
  includeUsageInStream: true,
};
function translate(
  messages: unknown[],
  overrides: Record<string, unknown> = {},
) {
  return openaiToConverse({
    model,
    messages,
    ...overrides,
  } as OpenAi.Types.ChatCompletionsRequest).converseBody;
}

describe("explicit Bedrock caller caching", () => {
  test.each([
    { input: [{ type: "reasoning", summary: [] }] },
    { input: [{ role: "user", content: [null, { type: "input_audio" }] }] },
    { input: "question", tools: [{ type: "web_search" }] },
  ])(
    "keeps legacy handling of unmarked unsupported Responses fields: %j",
    (body) => {
      const { chatBody } = responsesToOpenaiChat(
        { model, ...body } as unknown as OpenAi.Types.ResponsesRequest,
        { preserveContentParts: true },
      );
      expect(() => openaiToConverse(chatBody)).not.toThrow();
      expect(JSON.stringify(openaiToConverse(chatBody))).not.toContain(
        "cachePoint",
      );
    },
  );

  test.each([
    { input: [{ type: "reasoning", summary: [], cache_control: marker }] },
    {
      input: [
        {
          role: "user",
          content: [{ type: "input_audio", cache_control: marker }],
        },
      ],
    },
  ])("rejects markers on unsupported Responses fields: %j", (body) => {
    expect(() =>
      openaiToConverse(
        responsesToOpenaiChat(
          { model, ...body } as unknown as OpenAi.Types.ResponsesRequest,
          { preserveContentParts: true },
        ).chatBody,
      ),
    ).toThrow(/cache_control/);
  });

  test.each([
    { content: "" },
    { content: [{ type: "text", text: "" }] },
    { content: " \n" },
    { content: [{ type: "text", text: "\n" }] },
  ])(
    "omits blank assistant content $content and keeps tool calls and results",
    ({ content }) => {
      const body = translate([
        { role: "user", content: "question" },
        {
          role: "assistant",
          content,
          tool_calls: [
            {
              type: "function",
              id: "call_1",
              function: { name: "read", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "result" },
        { role: "assistant", content },
        { role: "user", content: "Continue" },
      ]);
      expect(body.messages).toEqual([
        { role: "user", content: [{ text: "question" }] },
        {
          role: "assistant",
          content: [
            { toolUse: { toolUseId: "call_1", name: "read", input: {} } },
          ],
        },
        {
          role: "user",
          content: [
            {
              toolResult: {
                toolUseId: "call_1",
                content: [{ text: "result" }],
              },
            },
          ],
        },
        { role: "assistant", content: [{ text: "Acknowledged." }] },
        { role: "user", content: [{ text: "Continue" }] },
      ]);
      expect(JSON.stringify(body)).not.toContain("cachePoint");
    },
  );

  test("joins ordinary user content around an omitted turn and preserves its cache boundary", () => {
    expect(
      translate([
        { role: "user", content: " First ", cache_control: marker },
        { role: "assistant", content: "\n" },
        { role: "user", content: "Continue" },
        { role: "assistant", content: " " },
      ]).messages,
    ).toEqual([
      {
        role: "user",
        content: [{ text: " First " }, checkpoint, { text: "Continue" }],
      },
    ]);
  });

  test.each(["assistant", "user", "system"])(
    "omits blank %s turns with part or message checkpoints",
    (role) => {
      const body = translate([
        { role, content: " ", cache_control: marker },
        {
          role,
          content: [{ type: "text", text: "\n", cache_control: marker }],
        },
        { role: "user", content: "Question" },
        { role: "assistant", content: "Answer" },
      ]);
      expect(body.system).toBeUndefined();
      expect(body.messages).toEqual([
        { role: "user", content: [{ text: "Question" }] },
        { role: "assistant", content: [{ text: "Answer" }] },
      ]);
    },
  );

  test.each(["system", "user", "assistant"])(
    "keeps checkpoints on a blank %s continuation at the original prefix",
    (role) => {
      const body = translate([
        { role, content: "First" },
        { role, content: " ", cache_control: marker },
        {
          role,
          content: [
            { type: "text", text: "Next" },
            { type: "text", text: " ", cache_control: marker },
          ],
        },
      ]);
      expect(
        role === "system" ? body.system : body.messages?.[0].content,
      ).toEqual([{ text: "First" }, checkpoint, { text: "Next" }, checkpoint]);
    },
  );

  test("preserves the cacheable prefix when skipping a blank user turn between assistant messages", () => {
    const body = translate([
      { role: "user", content: "Question" },
      {
        role: "assistant",
        content: [
          { type: "text", text: " First " },
          { type: "text", text: " ", cache_control: marker },
        ],
      },
      { role: "user", content: " ", cache_control: marker },
      { role: "assistant", content: "Second" },
    ]);
    expect(body.messages).toEqual([
      { role: "user", content: [{ text: "Question" }] },
      {
        role: "assistant",
        content: [{ text: " First " }, checkpoint, { text: "Second" }],
      },
    ]);
  });

  test("keeps a checkpoint before a tool-result follow-up on the tool result", () => {
    const body = translate([
      { role: "user", content: "Question" },
      {
        role: "assistant",
        tool_calls: [
          {
            type: "function",
            id: "c",
            function: { name: "read", arguments: "{}" },
          },
        ],
      },
      { role: "tool", content: "Result", tool_call_id: "c" },
      {
        role: "user",
        content: [
          { type: "text", text: " ", cache_control: marker },
          { type: "text", text: "Continue" },
        ],
      },
    ]);
    expect(body.messages?.slice(2)).toEqual([
      {
        role: "user",
        content: [
          { toolResult: { toolUseId: "c", content: [{ text: "Result" }] } },
          checkpoint,
        ],
      },
      { role: "assistant", content: [{ text: "Acknowledged." }] },
      { role: "user", content: [{ text: "Continue" }] },
    ]);
  });

  test("keeps an opening user turn before a real tool call and its result", () => {
    const body = translate([
      { role: "user", content: "\n" },
      {
        role: "assistant",
        tool_calls: [
          {
            type: "function",
            id: "c",
            function: { name: "read", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "c", content: "Result" },
    ]);
    expect(body.messages).toEqual([
      { role: "user", content: [{ text: "[Empty user message]" }] },
      {
        role: "assistant",
        content: [{ toolUse: { toolUseId: "c", name: "read", input: {} } }],
      },
      {
        role: "user",
        content: [
          { toolResult: { toolUseId: "c", content: [{ text: "Result" }] } },
        ],
      },
    ]);
  });

  test("rejects an orphaned tool result instead of merging it with an ordinary user message", () => {
    expect(() =>
      translate([
        { role: "user", content: "Question" },
        { role: "assistant", content: " " },
        { role: "tool", tool_call_id: "missing", content: "Result" },
      ]),
    ).toThrow(/tool result must follow/);
  });

  test.each([{ gap: [] }, { gap: [{ role: "user", content: " " }] }])(
    "rejects an assistant continuation while a tool call is unanswered (%j)",
    ({ gap }) => {
      expect(() =>
        translate([
          { role: "user", content: "Question" },
          {
            role: "assistant",
            tool_calls: [
              {
                type: "function",
                id: "c",
                function: { name: "read", arguments: "{}" },
              },
            ],
          },
          ...gap,
          { role: "assistant", content: "Next" },
        ]),
      ).toThrow(/tool call must be followed/);
    },
  );

  test("replays parallel Responses function calls and their matching results in order", () => {
    const calls = ["a", "b"];
    const { chatBody } = responsesToOpenaiChat(
      {
        model,
        input: [
          { role: "user", content: "Question" },
          ...calls.map((call_id) => ({
            type: "function_call",
            name: "read",
            arguments: "{}",
            call_id,
          })),
          ...calls.map((call_id) => ({
            type: "function_call_output",
            call_id,
            output: call_id,
          })),
        ],
      } as OpenAi.Types.ResponsesRequest,
      { preserveContentParts: true },
    );
    expect(openaiToConverse(chatBody).converseBody.messages).toEqual([
      { role: "user", content: [{ text: "Question" }] },
      {
        role: "assistant",
        content: calls.map((toolUseId) => ({
          toolUse: { toolUseId, name: "read", input: {} },
        })),
      },
      {
        role: "user",
        content: calls.map((toolUseId) => ({
          toolResult: { toolUseId, content: [{ text: toolUseId }] },
        })),
      },
    ]);
  });

  test("canonical base64 file bytes use the supported filename extension", () => {
    expect(
      translate([
        {
          role: "user",
          content: [
            {
              type: "file",
              file: { file_data: "e30=", filename: "reference.json" },
            },
          ],
        },
      ]).messages?.[0].content[1],
    ).toEqual({
      document: { format: "txt", name: "document", source: { bytes: "e30=" } },
    });
  });

  test("tool-result part markers never widen the caller's requested boundary", () => {
    expect(() =>
      translate([
        {
          role: "tool",
          tool_call_id: "call_1",
          content: [
            { type: "text", text: "first", cache_control: marker },
            { type: "text", text: "second" },
          ],
        },
      ]),
    ).toThrow(/complete tool result/);
    expect(
      translate([
        {
          role: "tool",
          tool_call_id: "call_1",
          content: [{ type: "text", text: "result", cache_control: marker }],
        },
      ]).messages?.[0].content,
    ).toEqual([
      { toolResult: { toolUseId: "call_1", content: [{ text: "result" }] } },
      checkpoint,
    ]);
  });

  test("document-only input gains companion text before the document and checkpoint", () => {
    expect(
      translate([
        {
          role: "user",
          content: [
            {
              type: "file",
              file: { file_data: "data:application/pdf;base64,cGRm" },
              cache_control: marker,
            },
          ],
        },
      ]).messages?.[0].content,
    ).toEqual([
      { text: "Please review the attached document." },
      {
        document: {
          format: "pdf",
          name: "document",
          source: { bytes: "cGRm" },
        },
      },
      checkpoint,
    ]);
  });

  test.each([
    { file_id: "file_1" },
    { file_url: "https://example.test/file.pdf" },
    { file_data: "data:application/zip;base64,e30=" },
    {},
  ])("rejects unresolved or unsupported file %j", (file) => {
    expect(() =>
      translate([{ role: "user", content: [{ type: "file", file }] }]),
    ).toThrow(/Bedrock/);
  });

  test("places system, assistant and growing tool-result markers without changing tool IDs", () => {
    const request = translate([
      {
        role: "system",
        content: [
          {
            type: "text",
            text: "stable",
            cache_control: { ...marker, ttl: "1h" },
          },
        ],
      },
      { role: "user", content: "question" },
      {
        role: "assistant",
        content: [{ type: "text", text: "checking" }],
        tool_calls: [
          {
            type: "function",
            id: "call_1",
            function: { name: "read", arguments: "{}" },
          },
        ],
        cache_control: marker,
      },
      {
        role: "tool",
        tool_call_id: "call_1",
        content: "result".repeat(1000),
        cache_control: marker,
      },
      {
        role: "tool",
        tool_call_id: "call_2",
        content: "second result",
        cache_control: marker,
      },
    ]);
    expect(request.system).toEqual([
      { text: "stable" },
      { cachePoint: { type: "default", ttl: "1h" } },
    ]);
    expect(request.messages?.[1].content).toEqual([
      { text: "checking" },
      { toolUse: { toolUseId: "call_1", name: "read", input: {} } },
      checkpoint,
    ]);
    expect(request.messages?.[2].content).toEqual([
      {
        toolResult: {
          toolUseId: "call_1",
          content: [{ text: "result".repeat(1000) }],
        },
      },
      checkpoint,
      {
        toolResult: {
          toolUseId: "call_2",
          content: [{ text: "second result" }],
        },
      },
      checkpoint,
    ]);
  });

  test("rejects malformed marker shapes", () => {
    for (const cache_control of [
      null,
      { type: "default" },
      { ...marker, ttl: 60 },
    ])
      expect(() =>
        translate([{ role: "user", content: "x", cache_control }]),
      ).toThrow(/cache_control/);
  });
});

describe("Bedrock gross usage on each translated transport", () => {
  test("splits mixed five-minute and one-hour cache writes without double counting", () => {
    const response = converseResponseToOpenai(
      {
        output: {
          message: { role: "assistant", content: [{ text: "answer" }] },
        },
        stopReason: "end_turn",
        usage: {
          inputTokens: 12,
          outputTokens: 3,
          totalTokens: 9015,
          cacheReadInputTokens: 8000,
          cacheWriteInputTokens: 1000,
          cacheDetails: [
            { ttl: "5m", inputTokens: 400 },
            { ttl: "1h", inputTokens: 600 },
          ],
        },
      },
      ctx,
    );
    const wire = chatCompletionToResponses(response, {
      responseId: "resp_test",
      createdUnix: 1,
      requestedModel: model,
    }).usage as ReturnType<typeof toResponsesUsage>;
    expect(wire).toMatchObject({
      input_tokens: 9012,
      total_tokens: 9015,
      input_tokens_details: {
        cached_tokens: 8000,
        cache_write_tokens: 1000,
        cache_write_1h_tokens: 600,
      },
    });
    expect(fromResponsesUsage(wire)).toMatchObject({
      inputTokens: 12,
      cacheReadTokens: 8000,
      cacheWriteTokens: 1000,
      cacheWrite1hTokens: 600,
    });
  });

  test.each([
    [0, 0],
    [9000, 0],
    [0, 9000],
    [8000, 1000],
  ])("reads %i and writes %i", (reads, writes) => {
    const native = {
      inputTokens: 12,
      outputTokens: 3,
      totalTokens: 15 + reads + writes,
      cacheReadInputTokens: reads,
      cacheWriteInputTokens: writes,
      cacheDetails: writes ? [{ ttl: "1h" as const, inputTokens: writes }] : [],
    };
    const response = converseResponseToOpenai(
      {
        output: {
          message: { role: "assistant", content: [{ text: "answer" }] },
        },
        stopReason: "end_turn",
        usage: native,
      },
      ctx,
    );
    const responses = chatCompletionToResponses(response, {
      responseId: "resp_test",
      createdUnix: 1,
      requestedModel: model,
    });
    const wire = responses.usage as ReturnType<typeof toResponsesUsage>;
    expect(wire.input_tokens).toBe(12 + reads + writes);
    expect(wire.total_tokens).toBe(15 + reads + writes);
    expect(wire.input_tokens_details.cached_tokens).toBe(reads);
    expect(fromResponsesUsage(wire)).toMatchObject({
      inputTokens: 12,
      outputTokens: 3,
      cacheReadTokens: reads,
      cacheWriteTokens: writes,
    });
    const encoder = createConverseToOpenaiSseEncoder(ctx);
    encoder.encodeBedrockEvent({
      metadata: { usage: native, metrics: { latencyMs: 1 } },
    });
    // The usage chunk is held for the end of the stream, before [DONE].
    const [usageEvent] = new TextDecoder()
      .decode(encoder.formatEnd())
      .split("\n\n")
      .filter((frame) => frame.startsWith("data: {"));
    expect(JSON.parse(usageEvent.slice(6)).usage).toEqual(response.usage);
  });
});

test("rejects conflicting Bedrock tool markers and preserves matching boundaries", () => {
  const tool = {
    type: "function",
    cache_control: { type: "ephemeral", ttl: "5m" },
    function: {
      name: "lookup",
      parameters: {},
      cache_control: { type: "ephemeral", ttl: "1h" },
    },
  };
  expect(() =>
    translate([{ role: "user", content: "question" }], { tools: [tool] }),
  ).toThrow(/Conflicting.*cache_control/);
  tool.function.cache_control.ttl = "5m";
  expect(
    translate([{ role: "user", content: "question" }], { tools: [tool] })
      .toolConfig?.tools,
  ).toEqual([
    { toolSpec: { name: "lookup", inputSchema: { json: {} } } },
    { cachePoint: { type: "default", ttl: "5m" } },
  ]);
});
