import { describe, expect, test } from "vitest";
import type { Bedrock, OpenAi } from "@/types";
import {
  converseResponseToOpenai,
  type OpenaiContext,
  openaiToConverse,
} from "./bedrock-openai-translator";

type OpenAiRequest = OpenAi.Types.ChatCompletionsRequest;

function req(overrides: Partial<OpenAiRequest> = {}): OpenAiRequest {
  return {
    model: "zai.glm-4.7",
    messages: [{ role: "user", content: "hello" }],
    ...overrides,
  } as OpenAiRequest;
}

describe("openaiToConverse — request envelope", () => {
  test("sets modelId from OpenAI model", () => {
    const { converseBody } = openaiToConverse(req());
    expect(converseBody.modelId).toBe("zai.glm-4.7");
  });

  test("sets _isStreaming=false when stream is absent", () => {
    const { converseBody } = openaiToConverse(req());
    expect(converseBody._isStreaming).toBe(false);
  });

  test("sets _isStreaming=true when stream=true", () => {
    const { converseBody } = openaiToConverse(req({ stream: true }));
    expect(converseBody._isStreaming).toBe(true);
  });

  test("context captures requested model and a chat completion id", () => {
    const { openaiContext } = openaiToConverse(req());
    expect(openaiContext.requestedModel).toBe("zai.glm-4.7");
    expect(openaiContext.chatcmplId).toMatch(/^chatcmpl-/);
    expect(openaiContext.createdUnix).toBeGreaterThan(1_000_000_000);
  });

  test("context includeUsageInStream defaults false and respects stream_options", () => {
    const a = openaiToConverse(req()).openaiContext;
    expect(a.includeUsageInStream).toBe(false);

    const b = openaiToConverse(
      // oxlint-disable-next-line typescript/no-explicit-any -- schema doesn't yet describe stream_options
      req({ stream: true, stream_options: { include_usage: true } } as any),
    ).openaiContext;
    expect(b.includeUsageInStream).toBe(true);
  });
});

describe("openaiToConverse — messages", () => {
  test("user string content → single text block under user role", () => {
    const { converseBody } = openaiToConverse(
      req({ messages: [{ role: "user", content: "hi there" }] }),
    );
    expect(converseBody.messages).toEqual([
      { role: "user", content: [{ text: "hi there" }] },
    ]);
  });

  test("system message extracted into top-level system array", () => {
    const { converseBody } = openaiToConverse(
      req({
        messages: [
          { role: "system", content: "you are helpful" },
          { role: "user", content: "hi" },
        ],
      }),
    );
    expect(converseBody.system).toEqual([{ text: "you are helpful" }]);
    expect(converseBody.messages).toEqual([
      { role: "user", content: [{ text: "hi" }] },
    ]);
  });

  test("developer role is treated as system", () => {
    const { converseBody } = openaiToConverse(
      req({
        messages: [
          { role: "developer", content: "dev instructions" },
          { role: "user", content: "hi" },
        ],
      }),
    );
    expect(converseBody.system).toEqual([{ text: "dev instructions" }]);
  });

  test("multiple system messages are concatenated into system array", () => {
    const { converseBody } = openaiToConverse(
      req({
        messages: [
          { role: "system", content: "a" },
          { role: "system", content: "b" },
          { role: "user", content: "hi" },
        ],
      }),
    );
    expect(converseBody.system).toEqual([{ text: "a" }, { text: "b" }]);
  });

  test("assistant text message → assistant role + text block", () => {
    const { converseBody } = openaiToConverse(
      req({
        messages: [
          { role: "user", content: "q" },
          { role: "assistant", content: "a" },
          { role: "user", content: "q2" },
        ],
      }),
    );
    expect(converseBody.messages).toEqual([
      { role: "user", content: [{ text: "q" }] },
      { role: "assistant", content: [{ text: "a" }] },
      { role: "user", content: [{ text: "q2" }] },
    ]);
  });

  test("assistant tool_calls → toolUse blocks", () => {
    const { converseBody } = openaiToConverse(
      req({
        messages: [
          { role: "user", content: "call a tool" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_abc",
                type: "function",
                function: {
                  name: "get_weather",
                  arguments: '{"city":"SF"}',
                },
              },
            ],
          },
        ],
      }),
    );
    expect(converseBody.messages?.[1]).toEqual({
      role: "assistant",
      content: [
        {
          toolUse: {
            toolUseId: "call_abc",
            name: "get_weather",
            input: { city: "SF" },
          },
        },
      ],
    });
  });

  test("assistant text + tool_calls → [text, toolUse] blocks in order", () => {
    const { converseBody } = openaiToConverse(
      req({
        messages: [
          { role: "user", content: "q" },
          {
            role: "assistant",
            content: "thinking...",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "f", arguments: "{}" },
              },
            ],
          },
        ],
      }),
    );
    expect(converseBody.messages?.[1]).toEqual({
      role: "assistant",
      content: [
        { text: "thinking..." },
        { toolUse: { toolUseId: "call_1", name: "f", input: {} } },
      ],
    });
  });

  test("tool role message → user role with toolResult block", () => {
    const { converseBody } = openaiToConverse(
      req({
        messages: [
          { role: "user", content: "q" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "f", arguments: "{}" },
              },
            ],
          },
          {
            role: "tool",
            tool_call_id: "call_1",
            content: "result body",
          },
        ],
      }),
    );
    expect(converseBody.messages?.[2]).toEqual({
      role: "user",
      content: [
        {
          toolResult: {
            toolUseId: "call_1",
            content: [{ text: "result body" }],
          },
        },
      ],
    });
  });

  test("consecutive tool results are merged under one user message", () => {
    const { converseBody } = openaiToConverse(
      req({
        messages: [
          { role: "user", content: "q" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "c1",
                type: "function",
                function: { name: "f", arguments: "{}" },
              },
              {
                id: "c2",
                type: "function",
                function: { name: "g", arguments: "{}" },
              },
            ],
          },
          { role: "tool", tool_call_id: "c1", content: "r1" },
          { role: "tool", tool_call_id: "c2", content: "r2" },
        ],
      }),
    );
    // After the assistant, exactly one user message carrying both toolResults
    expect(converseBody.messages?.length).toBe(3);
    expect(converseBody.messages?.[2]).toEqual({
      role: "user",
      content: [
        {
          toolResult: {
            toolUseId: "c1",
            content: [{ text: "r1" }],
          },
        },
        {
          toolResult: {
            toolUseId: "c2",
            content: [{ text: "r2" }],
          },
        },
      ],
    });
  });
});

describe("openaiToConverse — image_url content blocks", () => {
  test("image/png data URL → image block", () => {
    const { converseBody } = openaiToConverse(
      req({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "look at this" },
              {
                type: "image_url",
                image_url: { url: "data:image/png;base64,iVBOR==" },
              },
            ],
          },
        ],
      }),
    );
    expect(converseBody.messages?.[0].content).toEqual([
      { text: "look at this" },
      { image: { format: "png", source: { bytes: "iVBOR==" } } },
    ]);
  });

  test("image_url with application/json data URL → document block (not an error)", () => {
    const { converseBody } = openaiToConverse(
      req({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "review this file" },
              {
                type: "image_url",
                image_url: { url: "data:application/json;base64,eyJhIjoxfQ==" },
              },
            ],
          },
        ],
      }),
    );
    const blocks = converseBody.messages?.[0].content;
    expect(blocks).toHaveLength(2);
    expect(blocks?.[1]).toMatchObject({
      document: { format: "txt", source: { bytes: "eyJhIjoxfQ==" } },
    });
  });

  test("image_url with unsupported mime type is rejected", () => {
    expect(() =>
      openaiToConverse(
        req({
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "hello" },
                {
                  type: "image_url",
                  image_url: {
                    url: "data:application/octet-stream;base64,AAAA==",
                  },
                },
              ],
            },
          ],
        }),
      ),
    ).toThrow(/Unsupported Bedrock/);
  });

  test("text + valid image + json file → text, image, document blocks in order", () => {
    const { converseBody } = openaiToConverse(
      req({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "here are files" },
              {
                type: "image_url",
                image_url: { url: "data:image/png;base64,iVBOR==" },
              },
              {
                type: "image_url",
                image_url: { url: "data:application/json;base64,eyJhIjoxfQ==" },
              },
            ],
          },
        ],
      }),
    );
    expect(converseBody.messages?.[0].content).toEqual([
      { text: "here are files" },
      { image: { format: "png", source: { bytes: "iVBOR==" } } },
      {
        document: {
          format: "txt",
          name: "document",
          source: { bytes: "eyJhIjoxfQ==" },
        },
      },
    ]);
  });

  test("document-only user message → placeholder text prepended", () => {
    const { converseBody } = openaiToConverse(
      req({
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image_url",
                image_url: {
                  url: "data:application/pdf;base64,JVBERi0=",
                },
              },
            ],
          },
        ],
      }),
    );
    const blocks = converseBody.messages?.[0].content ?? [];
    expect(blocks[0]).toMatchObject({ text: expect.stringMatching(/\S/) });
    expect(blocks[1]).toMatchObject({
      document: { format: "pdf", source: { bytes: "JVBERi0=" } },
    });
  });
});

describe("openaiToConverse — tools + tool_choice", () => {
  const tools = [
    {
      type: "function" as const,
      function: {
        name: "get_weather",
        description: "Get the weather",
        parameters: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      },
    },
  ];

  test("tools[] → toolConfig.tools[].toolSpec", () => {
    const { converseBody } = openaiToConverse(
      req({ tools } as Partial<OpenAiRequest>),
    );
    expect(converseBody.toolConfig?.tools).toEqual([
      {
        toolSpec: {
          name: "get_weather",
          description: "Get the weather",
          inputSchema: { json: tools[0].function.parameters },
        },
      },
    ]);
  });

  test('tool_choice "auto" → {auto:{}}', () => {
    const { converseBody } = openaiToConverse(
      req({ tools, tool_choice: "auto" } as Partial<OpenAiRequest>),
    );
    expect(converseBody.toolConfig?.toolChoice).toEqual({ auto: {} });
  });

  test('tool_choice "required" → {any:{}}', () => {
    const { converseBody } = openaiToConverse(
      req({ tools, tool_choice: "required" } as Partial<OpenAiRequest>),
    );
    expect(converseBody.toolConfig?.toolChoice).toEqual({ any: {} });
  });

  test('tool_choice "none" → toolConfig omitted entirely', () => {
    const { converseBody } = openaiToConverse(
      req({ tools, tool_choice: "none" } as Partial<OpenAiRequest>),
    );
    expect(converseBody.toolConfig).toBeUndefined();
  });

  test("tool_choice {type:function, function:{name}} → {tool:{name}}", () => {
    const { converseBody } = openaiToConverse(
      req({
        tools,
        tool_choice: { type: "function", function: { name: "get_weather" } },
      } as Partial<OpenAiRequest>),
    );
    expect(converseBody.toolConfig?.toolChoice).toEqual({
      tool: { name: "get_weather" },
    });
  });
});

describe("openaiToConverse — response_format", () => {
  const schema = {
    type: "object",
    properties: { status: { type: "string", enum: ["ready"] } },
    required: ["status"],
    additionalProperties: false,
  };

  test("json_schema becomes the Converse structured output constraint", () => {
    const { converseBody } = openaiToConverse(
      req({
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "status_result",
            description: "The service status",
            strict: true,
            schema,
          },
        },
      }),
    );
    const jsonSchema =
      converseBody.outputConfig?.textFormat?.structure.jsonSchema;
    expect(converseBody.outputConfig?.textFormat?.type).toBe("json_schema");
    expect(jsonSchema?.name).toBe("status_result");
    expect(jsonSchema?.description).toBe("The service status");
    // Converse takes the schema as a string; every keyword must survive.
    expect(JSON.parse(jsonSchema?.schema ?? "")).toEqual(schema);
  });

  test.each([
    { type: "json_object" as const },
    { type: "text" as const },
    // A format that names no schema has nothing for Converse to enforce.
    { type: "json_schema" as const, json_schema: { name: "status_result" } },
  ])(
    "$type without a schema is accepted and sets no constraint",
    (response_format) => {
      const { converseBody } = openaiToConverse(req({ response_format }));
      expect(converseBody.outputConfig).toBeUndefined();
      expect(converseBody.messages).toEqual([
        { role: "user", content: [{ text: "hello" }] },
      ]);
    },
  );
});

describe("openaiToConverse — inference config", () => {
  test("maps temperature, top_p, max_tokens, stop to inferenceConfig", () => {
    const { converseBody } = openaiToConverse(
      req({
        temperature: 0.7,
        max_tokens: 256,
        // oxlint-disable-next-line typescript/no-explicit-any -- schema currently narrow
      } as any),
    );
    expect(converseBody.inferenceConfig).toMatchObject({
      temperature: 0.7,
      maxTokens: 256,
    });
  });

  test("maps top_p → topP and stop → stopSequences (array)", () => {
    const { converseBody } = openaiToConverse(
      // oxlint-disable-next-line typescript/no-explicit-any -- extension params
      req({ top_p: 0.9, stop: ["END", "STOP"] } as any),
    );
    expect(converseBody.inferenceConfig?.topP).toBe(0.9);
    expect(converseBody.inferenceConfig?.stopSequences).toEqual([
      "END",
      "STOP",
    ]);
  });

  test("stop as a single string is wrapped in an array", () => {
    const { converseBody } = openaiToConverse(
      // oxlint-disable-next-line typescript/no-explicit-any -- extension params
      req({ stop: "END" } as any),
    );
    expect(converseBody.inferenceConfig?.stopSequences).toEqual(["END"]);
  });

  test("inferenceConfig is undefined when no sampling params are provided", () => {
    const { converseBody } = openaiToConverse(req());
    expect(converseBody.inferenceConfig).toBeUndefined();
  });

  test.each([
    [undefined, 32, 32],
    [64, 32, 32],
    [64, null, 64],
    [64, undefined, 64],
  ])(
    "maps max_tokens %s and max_completion_tokens %s to maxTokens %s",
    (max_tokens, max_completion_tokens, expected) => {
      const { converseBody } = openaiToConverse(
        // oxlint-disable-next-line typescript/no-explicit-any -- extension params, same as the cases above
        req({ max_tokens, max_completion_tokens } as any),
      );
      expect(converseBody.inferenceConfig?.maxTokens).toBe(expected);
    },
  );
});

describe("openaiToConverse — images", () => {
  const png1x1 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

  test("data-URL image → {image:{format, source:{bytes}}}", () => {
    const { converseBody } = openaiToConverse(
      req({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "what is this?" },
              {
                type: "image_url",
                image_url: { url: `data:image/png;base64,${png1x1}` },
              },
            ],
          },
        ],
      }),
    );
    const content = converseBody.messages?.[0].content;
    expect(content?.[0]).toEqual({ text: "what is this?" });
    expect(content?.[1]).toEqual({
      image: { format: "png", source: { bytes: png1x1 } },
    });
  });

  test("non-data-URL image_url is rejected", () => {
    expect(() =>
      openaiToConverse(
        req({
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
        }),
      ),
    ).toThrow(/base64 data URL/);
  });
});

// =============================================================================
// Response translator
// =============================================================================

const ctx: OpenaiContext = {
  chatcmplId: "chatcmpl-test-id",
  createdUnix: 1_700_000_000,
  requestedModel: "zai.glm-4.7",
  includeUsageInStream: false,
};

function bedrockResp(
  overrides: Partial<Bedrock.Types.ConverseResponse> = {},
): Bedrock.Types.ConverseResponse {
  return {
    output: {
      message: {
        role: "assistant",
        content: [{ text: "hello" }],
      },
    },
    stopReason: "end_turn",
    usage: { inputTokens: 10, outputTokens: 5 },
    ...overrides,
  };
}

describe("converseResponseToOpenai — envelope", () => {
  test("wraps in OpenAI chat.completion envelope using context", () => {
    const out = converseResponseToOpenai(bedrockResp(), ctx);
    expect(out.id).toBe("chatcmpl-test-id");
    expect(out.object).toBe("chat.completion");
    expect(out.created).toBe(1_700_000_000);
    expect(out.model).toBe("zai.glm-4.7");
  });

  test("single choice at index 0 with role=assistant", () => {
    const out = converseResponseToOpenai(bedrockResp(), ctx);
    expect(out.choices).toHaveLength(1);
    expect(out.choices[0].index).toBe(0);
    expect(out.choices[0].message.role).toBe("assistant");
  });
});

describe("converseResponseToOpenai — content", () => {
  test("text blocks concatenated into message.content", () => {
    const out = converseResponseToOpenai(
      bedrockResp({
        output: {
          message: {
            role: "assistant",
            content: [{ text: "hello " }, { text: "world" }],
          },
        },
      }),
      ctx,
    );
    expect(out.choices[0].message.content).toBe("hello world");
  });

  test("toolUse blocks → tool_calls with JSON-stringified arguments", () => {
    const out = converseResponseToOpenai(
      bedrockResp({
        output: {
          message: {
            role: "assistant",
            content: [
              {
                toolUse: {
                  toolUseId: "t_1",
                  name: "get_weather",
                  input: { city: "SF" },
                },
              },
            ],
          },
        },
        stopReason: "tool_use",
      }),
      ctx,
    );
    expect(out.choices[0].message.tool_calls).toEqual([
      {
        id: "t_1",
        type: "function",
        function: {
          name: "get_weather",
          arguments: '{"city":"SF"}',
        },
      },
    ]);
  });

  test("text + toolUse in one response → both content and tool_calls populated", () => {
    const out = converseResponseToOpenai(
      bedrockResp({
        output: {
          message: {
            role: "assistant",
            content: [
              { text: "let me check" },
              {
                toolUse: {
                  toolUseId: "t_1",
                  name: "f",
                  input: {},
                },
              },
            ],
          },
        },
        stopReason: "tool_use",
      }),
      ctx,
    );
    expect(out.choices[0].message.content).toBe("let me check");
    expect(out.choices[0].message.tool_calls?.[0].id).toBe("t_1");
  });
});

describe("converseResponseToOpenai — finish_reason mapping", () => {
  test.each([
    ["end_turn", "stop"],
    ["stop_sequence", "stop"],
    ["tool_use", "tool_calls"],
    ["max_tokens", "length"],
    ["model_context_window_exceeded", "length"],
    ["guardrail_intervened", "content_filter"],
    ["content_filtered", "content_filter"],
  ] as const)("%s → %s", (stopReason, expected) => {
    const out = converseResponseToOpenai(
      bedrockResp({
        stopReason: stopReason as Bedrock.Types.ConverseResponse["stopReason"],
      }),
      ctx,
    );
    expect(out.choices[0].finish_reason).toBe(expected);
  });
});

describe("converseResponseToOpenai — usage", () => {
  test("maps inputTokens/outputTokens to prompt/completion tokens with total", () => {
    const out = converseResponseToOpenai(
      bedrockResp({ usage: { inputTokens: 42, outputTokens: 15 } }),
      ctx,
    );
    expect(out.usage).toEqual({
      prompt_tokens: 42,
      completion_tokens: 15,
      total_tokens: 57,
    });
  });
});

describe("Bedrock reasoning translation", () => {
  test.each([
    "amazon.nova-2-lite-v1:0",
    "eu.amazon.nova-2-lite-v1:0",
    "global.amazon.nova-2-lite-v1:0",
  ])("maps the verified Nova dialect for %s", (model) => {
    expect(
      openaiToConverse(
        req({ model, reasoning_effort: "medium", max_completion_tokens: 400 }),
      ).converseBody,
    ).toMatchObject({
      inferenceConfig: { maxTokens: 400 },
      additionalModelRequestFields: {
        reasoningConfig: { type: "enabled", maxReasoningEffort: "medium" },
      },
    });
  });

  test.each([undefined, null, "none" as const])(
    "leaves default reasoning unchanged (%s)",
    (reasoning_effort) => {
      expect(
        openaiToConverse(
          req({ model: "eu.amazon.nova-2-lite-v1:0", reasoning_effort }),
        ).converseBody.additionalModelRequestFields,
      ).toBeUndefined();
    },
  );

  test.each([
    "anthropic.claude-sonnet-4-5",
    "openai.gpt-oss-20b-1:0",
    "us.deepseek.r1-v1:0",
  ])("accepts explicitly disabled reasoning for %s", (model) => {
    expect(
      openaiToConverse(req({ model, reasoning_effort: "none" })).converseBody
        .additionalModelRequestFields,
    ).toBeUndefined();
  });

  test.each([
    "global.openai.gpt-6-luna",
    "us.deepseek.r1-v1:0",
    "qwen.qwen3-32b-v1:0",
    "global.moonshotai.kimi-k3",
    "anthropic.claude-3-haiku-20240307-v1:0",
    "amazon.nova-lite-v1:0",
    "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc",
    "custom-model",
  ])(
    "rejects an effort for a model without a Converse dialect: %s",
    (model) => {
      expect(() =>
        openaiToConverse(req({ model, reasoning_effort: "medium" })),
      ).toThrow("AWS documents no Converse reasoning setting");
    },
  );

  test.each(["minimal", "xhigh", "max"] as const)(
    "rejects unsupported effort %s instead of dropping it",
    (reasoning_effort) => {
      expect(() =>
        openaiToConverse(
          req({ model: "eu.amazon.nova-2-lite-v1:0", reasoning_effort }),
        ),
      ).toThrow("must be low, medium, or high");
    },
  );

  test.each([
    { max_tokens: 400 },
    { max_completion_tokens: 400 },
    { temperature: 0 },
    { top_p: 0.5 },
  ])(
    "rejects Nova high with incompatible explicit parameter %j",
    (override) => {
      expect(() =>
        openaiToConverse(
          req({
            model: "eu.amazon.nova-2-lite-v1:0",
            reasoning_effort: "high",
            ...override,
          }),
        ),
      ).toThrow("Nova high reasoning requires");
    },
  );

  test("allows Nova high without conflicting inference parameters", () => {
    expect(
      openaiToConverse(
        req({ model: "eu.amazon.nova-2-lite-v1:0", reasoning_effort: "high" }),
      ).converseBody,
    ).toMatchObject({
      additionalModelRequestFields: {
        reasoningConfig: { type: "enabled", maxReasoningEffort: "high" },
      },
    });
  });

  test("returns reasoning separately from answer and tool calls without exposing signatures or redacted bytes", () => {
    const output = converseResponseToOpenai(
      bedrockResp({
        output: {
          message: {
            role: "assistant",
            content: [
              {
                reasoningContent: {
                  reasoningText: {
                    text: "[REDACTED]",
                    signature: "opaque-signature",
                  },
                },
              },
              { reasoningContent: { redactedContent: "opaque-bytes" } },
              { text: "42" },
              { toolUse: { toolUseId: "call-1", name: "lookup", input: {} } },
            ],
          },
        },
      }),
      ctx,
    );
    expect(output.choices[0].message).toMatchObject({
      content: "42",
      reasoning_content: "[REDACTED]",
      tool_calls: [{ id: "call-1" }],
    });
    expect(JSON.stringify(output)).not.toContain("opaque-");
  });
});

describe("Bedrock reasoning translation — Claude adaptive thinking", () => {
  test.each([
    ["us.anthropic.claude-sonnet-4-6", "medium"],
    ["anthropic.claude-opus-4-6-v1", "max"],
    ["global.anthropic.claude-opus-4-8", "xhigh"],
    ["anthropic.claude-opus-5-5", "low"],
    ["global.anthropic.claude-fable-5-2", "high"],
  ] as const)(
    "maps %s/%s to adaptive thinking with an effort",
    (model, effort) => {
      const { converseBody } = openaiToConverse(
        req({ model, reasoning_effort: effort, max_completion_tokens: 4000 }),
      );
      expect(converseBody.additionalModelRequestFields).toEqual({
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort },
      });
      // Adaptive thinking has no budget, so the caller's cap is kept as sent.
      expect(converseBody.inferenceConfig).toEqual({ maxTokens: 4000 });
    },
  );

  test("rejects xhigh on the 4.6 models, which take max but not xhigh", () => {
    expect(() =>
      openaiToConverse(
        req({
          model: "us.anthropic.claude-sonnet-4-6",
          reasoning_effort: "xhigh",
        }),
      ),
    ).toThrow("must be low, medium, high, or max");
  });

  test("keeps the effort on a tool-result continuation", () => {
    const { converseBody } = openaiToConverse(
      req({
        model: "us.anthropic.claude-opus-4-7",
        reasoning_effort: "high",
        messages: toolLoop(),
      }),
    );
    expect(converseBody.additionalModelRequestFields).toMatchObject({
      output_config: { effort: "high" },
    });
  });
});

describe("Bedrock reasoning translation — Claude extended thinking", () => {
  test.each([
    ["anthropic.claude-sonnet-4-5-20250929-v1:0", "low", 1024],
    ["us.anthropic.claude-haiku-4-5-20251001-v1:0", "medium", 8192],
    ["anthropic.claude-opus-4-5-20251101-v1:0", "high", 24576],
    ["us.anthropic.claude-3-7-sonnet-20250219-v1:0", "medium", 8192],
    ["anthropic.claude-sonnet-4-20250514-v1:0", "low", 1024],
    ["anthropic.claude-opus-4-1-20250805-v1:0", "high", 24576],
  ] as const)(
    "maps %s/%s to a %i-token thinking budget",
    (model, effort, budget) => {
      const { converseBody } = openaiToConverse(
        req({ model, reasoning_effort: effort }),
      );
      expect(converseBody.additionalModelRequestFields).toEqual({
        thinking: { type: "enabled", budget_tokens: budget },
      });
      // Without a caller cap, the answer gets room above the budget.
      expect(converseBody.inferenceConfig).toEqual({
        maxTokens: budget + 8192,
      });
    },
  );

  test("fits the budget under the caller's output cap", () => {
    const { converseBody } = openaiToConverse(
      req({
        model: "anthropic.claude-sonnet-4-5",
        reasoning_effort: "high",
        max_completion_tokens: 16000,
      }),
    );
    expect(converseBody.additionalModelRequestFields).toEqual({
      thinking: { type: "enabled", budget_tokens: 15999 },
    });
    expect(converseBody.inferenceConfig).toEqual({ maxTokens: 16000 });
  });

  test("rejects a cap too small for Claude's minimum budget", () => {
    expect(() =>
      openaiToConverse(
        req({
          model: "anthropic.claude-sonnet-4-5",
          reasoning_effort: "low",
          max_tokens: 1024,
        }),
      ),
    ).toThrow("needs max_completion_tokens above 1024");
  });

  test.each([
    { temperature: 0.2 },
    { top_p: 0.9 },
    { tool_choice: "required" },
    { tool_choice: { type: "function", function: { name: "get_weather" } } },
  ])("rejects thinking with incompatible parameter %j", (override) => {
    expect(() =>
      openaiToConverse(
        req({
          model: "anthropic.claude-sonnet-4-5",
          reasoning_effort: "medium",
          tools: [weatherTool()],
          ...override,
        } as Partial<OpenAiRequest>),
      ),
    ).toThrow("Claude extended thinking cannot be combined with");
  });

  test("sends no thinking when continuing a tool-use turn", () => {
    const { converseBody } = openaiToConverse(
      req({
        model: "anthropic.claude-sonnet-4-5",
        reasoning_effort: "medium",
        temperature: 0.2,
        max_completion_tokens: 2000,
        messages: toolLoop(),
      }),
    );
    expect(converseBody.additionalModelRequestFields).toBeUndefined();
    expect(converseBody.inferenceConfig).toEqual({
      maxTokens: 2000,
      temperature: 0.2,
    });
  });

  test("thinks again once the user opens a new turn", () => {
    const { converseBody } = openaiToConverse(
      req({
        model: "anthropic.claude-sonnet-4-5",
        reasoning_effort: "low",
        messages: [
          ...toolLoop(),
          { role: "assistant", content: "It is sunny." },
          { role: "user", content: "And tomorrow?" },
        ] as OpenAiRequest["messages"],
      }),
    );
    expect(converseBody.additionalModelRequestFields).toEqual({
      thinking: { type: "enabled", budget_tokens: 1024 },
    });
  });
});

describe("Bedrock reasoning translation — reasoning_effort models", () => {
  test.each([
    ["openai.gpt-oss-20b-1:0", "low"],
    ["us-gov.openai.gpt-oss-120b-1:0", "high"],
    ["openai.gpt-oss-safeguard-120b", "medium"],
    ["us.zai.glm-5.3", "xhigh"],
    ["global.zai.glm-5.4", "max"],
  ] as const)("passes %s/%s as reasoning_effort", (model, effort) => {
    expect(
      openaiToConverse(req({ model, reasoning_effort: effort })).converseBody
        .additionalModelRequestFields,
    ).toEqual({ reasoning_effort: effort });
  });

  test.each([
    ["openai.gpt-oss-20b-1:0", "xhigh", "must be low, medium, or high"],
    ["global.zai.glm-5.4", "medium", "must be low, high, or max"],
  ] as const)("rejects %s/%s", (model, effort, message) => {
    expect(() =>
      openaiToConverse(req({ model, reasoning_effort: effort })),
    ).toThrow(message);
  });
});

function weatherTool() {
  return {
    type: "function" as const,
    function: { name: "get_weather", parameters: { type: "object" } },
  };
}

function toolLoop(): OpenAiRequest["messages"] {
  return [
    { role: "user", content: "Weather in Paris?" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "get_weather", arguments: '{"city":"Paris"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "20C, sunny" },
  ] as OpenAiRequest["messages"];
}
