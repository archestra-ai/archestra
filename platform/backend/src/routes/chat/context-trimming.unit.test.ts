import type { ModelMessage } from "ai";
import { describe, expect, test } from "vitest";
import {
  capToolResultOutputs,
  estimateModelMessageChars,
  parseContextLengthError,
  shouldProbeTextStreamForContextTrimRetry,
  trimMessagesToTokenLimit,
} from "./context-trimming";

const msg = (role: ModelMessage["role"], content: string): ModelMessage =>
  ({ role, content }) as ModelMessage;

describe("parseContextLengthError", () => {
  test("parses limit and requested tokens from LiteLLM error message", () => {
    const error = new Error(
      'litellm.BadRequestError: Hosted_vllmException - {"error":{"message":"You passed 8193 input tokens and requested 0 output tokens. However, the model\'s context length is only 8192 tokens, resulting in a maximum input length of 8192 tokens.","type":"BadRequestError","param":"input_tokens","code":400}}',
    );
    expect(parseContextLengthError(error)).toEqual({
      maxInputTokens: 8192,
      requestedTokens: 8193,
    });
  });

  test("parses limit and requested tokens from OpenRouter-style error message", () => {
    const error = new Error(
      "This endpoint's maximum context length is 262144 tokens. However, you requested about 285869 tokens (279144 of text input, 6725 of tool input). Please reduce the length of either one.",
    );
    expect(parseContextLengthError(error)).toEqual({
      maxInputTokens: 262144,
      requestedTokens: 285869,
    });
  });

  test("parses limit alone when the requested count is absent", () => {
    const error = new Error(
      "the model supports a maximum context length is 128000 tokens",
    );
    expect(parseContextLengthError(error)).toEqual({
      maxInputTokens: 128000,
      requestedTokens: undefined,
    });
  });

  test("parses the Anthropic over-length shape relayed by Bedrock", () => {
    // Shape the chat sees: an APICallError whose responseBody is the proxy's
    // JSON envelope wrapping Bedrock's relay of the model's own message.
    const error = new Error(
      JSON.stringify({
        error: {
          message:
            "Bedrock API error (400): The model returned the following errors: prompt is too long: 1000034 tokens > 1000000 maximum",
          type: "api_validation_error",
        },
      }),
    );
    expect(parseContextLengthError(error)).toEqual({
      maxInputTokens: 1000000,
      requestedTokens: 1000034,
    });
  });

  test("parses the Anthropic over-length shape from the native API", () => {
    const error = new Error(
      '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 219974 tokens > 199999 maximum"}}',
    );
    expect(parseContextLengthError(error)).toEqual({
      maxInputTokens: 199999,
      requestedTokens: 219974,
    });
  });

  test("subtracts the output reservation when it is what overflows the window", () => {
    const error = new Error(
      "input length and max_tokens exceed context limit: 190000 + 20000 > 200000",
    );
    // Trimming to the bare 200000 window would be rejected again, because the
    // 20000-token output reservation is counted against it too.
    expect(parseContextLengthError(error)).toEqual({
      maxInputTokens: 180000,
      requestedTokens: 190000,
    });
  });

  test("subtracts the output reservation from vLLM's window and marks its prompt count as a floor", () => {
    const error = new Error(
      '{"error":{"message":"This model\'s maximum context length is 131072 tokens. However, you requested 32768 output tokens and your prompt contains at least 98305 input tokens, for a total of at least 131073 tokens. Please reduce the length of the input prompt or the number of requested output tokens. (parameter=input_tokens, value=98305)","type":"BadRequestError","param":"input_tokens","code":400}}',
    );
    expect(parseContextLengthError(error)).toEqual({
      maxInputTokens: 98304,
      requestedTokens: 98305,
      requestedTokensIsLowerBound: true,
    });
  });

  test("returns null for unrelated errors", () => {
    expect(
      parseContextLengthError(new Error("rate limit exceeded")),
    ).toBeNull();
  });

  test("returns null for non-error values", () => {
    expect(parseContextLengthError(null)).toBeNull();
    expect(parseContextLengthError(undefined)).toBeNull();
    expect(parseContextLengthError(42)).toBeNull();
  });
});

describe("shouldProbeTextStreamForContextTrimRetry", () => {
  test("skips the textStream probe for Gemini", () => {
    expect(shouldProbeTextStreamForContextTrimRetry("gemini")).toBe(false);
  });

  test("keeps the textStream probe enabled for OpenAI-compatible flows", () => {
    expect(shouldProbeTextStreamForContextTrimRetry("openai")).toBe(true);
    expect(shouldProbeTextStreamForContextTrimRetry("vllm")).toBe(true);
  });
});

describe("Bedrock context-overflow recovery", () => {
  test("a rejected over-length Bedrock turn trims down to something that fits", () => {
    // A conversation whose real token count the provider put just over a 1M
    // window. The retry has to bring it under the reported limit, keep the
    // user's latest request, and leave the payload structurally valid.
    const history: ModelMessage[] = Array.from({ length: 40 }, (_, i) =>
      msg(i % 2 === 0 ? "user" : "assistant", `turn ${i} ${"x".repeat(2000)}`),
    );
    const messages = [...history, msg("user", "now use the reporting tool")];

    const parsed = parseContextLengthError(
      new Error(
        "Bedrock API error (400): The model returned the following errors: prompt is too long: 1000034 tokens > 1000000 maximum",
      ),
    );
    expect(parsed).not.toBeNull();

    const trimmed = trimMessagesToTokenLimit({
      messages,
      maxTokens: parsed?.maxInputTokens ?? 0,
      requestedTokens: parsed?.requestedTokens,
    });

    // The provider counted the original at ~1.00M tokens against a 1M limit, so
    // the retry must be strictly smaller than what was rejected.
    const charsOf = (list: ModelMessage[]) =>
      list.reduce((sum, m) => sum + JSON.stringify(m.content).length, 0);
    expect(charsOf(trimmed)).toBeLessThan(charsOf(messages));
    expect(trimmed[trimmed.length - 1].content).toBe(
      "now use the reporting tool",
    );
  });
});

describe("trimMessagesToTokenLimit", () => {
  test("returns messages unchanged if within budget", () => {
    const messages = [msg("user", "hi")];
    expect(trimMessagesToTokenLimit({ messages, maxTokens: 10000 })).toBe(
      messages,
    );
  });

  test("returns empty array unchanged", () => {
    expect(trimMessagesToTokenLimit({ messages: [], maxTokens: 100 })).toEqual(
      [],
    );
  });

  test("drops middle messages first (oldest)", () => {
    const messages = [
      msg("user", "a".repeat(100)),
      msg("assistant", "b".repeat(100)),
      msg("user", "c".repeat(100)),
    ];
    // Budget fits ~2 messages worth + trim note
    const result = trimMessagesToTokenLimit({ messages, maxTokens: 60 });
    // Should have dropped the first message, kept last
    expect(result.some((m) => m.content === "a".repeat(100))).toBe(false);
    expect(result[result.length - 1].content).toBe("c".repeat(100));
  });

  test("drops system messages after middle messages", () => {
    const messages = [
      msg("system", "x".repeat(200)),
      msg("user", "a".repeat(200)),
      msg("user", "b".repeat(200)),
    ];
    // Very tight budget — only last message fits
    const result = trimMessagesToTokenLimit({ messages, maxTokens: 60 });
    expect(
      result.some((m) => m.role === "system" && m.content === "x".repeat(200)),
    ).toBe(false);
  });

  test("truncates last message if still over budget", () => {
    const messages = [msg("user", "a".repeat(1000))];
    const result = trimMessagesToTokenLimit({ messages, maxTokens: 10 });
    const lastContent = result[result.length - 1].content as string;
    expect(lastContent.length).toBeLessThan(1000);
  });

  test("adds trim note only when trimmed", () => {
    const small = [msg("user", "hi")];
    expect(
      trimMessagesToTokenLimit({ messages: small, maxTokens: 10000 })[0]
        .content,
    ).toBe("hi");

    const big = [
      msg("user", "a".repeat(200)),
      msg("assistant", "b".repeat(200)),
      msg("user", "c".repeat(200)),
    ];
    const result = trimMessagesToTokenLimit({ messages: big, maxTokens: 60 });
    expect(result[0].role).toBe("system");
    expect(result[0].content).toContain("trimmed");
  });

  test("keeps last message even with single message", () => {
    const messages = [msg("user", "hello")];
    const result = trimMessagesToTokenLimit({ messages, maxTokens: 1 });
    expect(result.some((m) => m.role === "user")).toBe(true);
  });

  test("reserves budget for the separately-sent system prompt", () => {
    const messages = [msg("user", "a".repeat(40))];
    // 20 tokens * 4 chars = 80 char budget; the 40-char message fits alone.
    expect(trimMessagesToTokenLimit({ messages, maxTokens: 20 })).toHaveLength(
      1,
    );
    // A 200-char system prompt overruns the same budget, forcing a trim.
    const result = trimMessagesToTokenLimit({
      messages,
      maxTokens: 20,
      systemPrompt: "s".repeat(200),
    });
    // Nothing of the request fits, so the trim notice is the only (user) turn.
    expect(result.map((m) => m.role)).toEqual(["user"]);
  });

  test("drops (never corrupts) a structured last message over budget", () => {
    const toolMessage = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_1",
          toolName: "search",
          output: { type: "text", value: "x".repeat(1000) },
        },
      ],
    } as ModelMessage;
    const result = trimMessagesToTokenLimit({
      messages: [toolMessage],
      maxTokens: 5,
    });
    // The structured message is dropped, not turned into a truncated JSON
    // string; every surviving message keeps array/string content intact.
    expect(result.some((m) => m === toolMessage)).toBe(false);
    for (const m of result) {
      const isStringOrArray =
        typeof m.content === "string" || Array.isArray(m.content);
      expect(isStringOrArray).toBe(true);
    }
  });

  test("preserves the text of a structured last message, dropping image parts", () => {
    // a current user turn carrying both text and an image; the image blows the
    // budget but the text request must survive the retry.
    const userMessage = {
      role: "user",
      content: [
        { type: "text", text: "summarize this screenshot" },
        { type: "image", image: `data:image/png;base64,${"A".repeat(2000)}` },
      ],
    } as ModelMessage;
    const result = trimMessagesToTokenLimit({
      messages: [userMessage],
      maxTokens: 50,
    });
    // the text request survives as string content; no oversized image part.
    const surviving = result.find((m) => m.role === "user");
    expect(surviving?.content).toBe("summarize this screenshot");
  });

  test("trims token-dense payloads when the provider reported the request's token count", () => {
    // A payload at ~2 chars/token: the 4-chars/token default budget
    // (maxTokens * 4 = 400 chars) exceeds the 300-char payload, so without the
    // provider-reported count nothing would be trimmed and the retry would
    // fail identically.
    const messages = [
      msg("user", "a".repeat(100)),
      msg("tool" as ModelMessage["role"], "b".repeat(100)),
      msg("user", "c".repeat(100)),
    ];
    const untrimmed = trimMessagesToTokenLimit({ messages, maxTokens: 100 });
    expect(untrimmed).toBe(messages);

    // Provider says the 300-char payload was 150 tokens (2 chars/token) against
    // a 100-token limit — the derived budget forces a real trim.
    const trimmed = trimMessagesToTokenLimit({
      messages,
      maxTokens: 100,
      requestedTokens: 150,
    });
    expect(trimmed.some((m) => m.content === "a".repeat(100))).toBe(false);
    expect(trimmed[trimmed.length - 1].content).toBe("c".repeat(100));
  });

  test("cuts deeper when the reported token count is only a floor", () => {
    const messages = [msg("user", "a".repeat(3000))];
    const size = (trimmed: ModelMessage[]) =>
      trimmed.reduce((sum, m) => sum + (m.content as string).length, 0);
    const exact = trimMessagesToTokenLimit({
      messages,
      maxTokens: 1000,
      requestedTokens: 1001,
    });
    const floor = trimMessagesToTokenLimit({
      messages,
      maxTokens: 1000,
      requestedTokens: 1001,
      requestedTokensIsLowerBound: true,
    });

    expect(size(floor)).toBeLessThan(size(exact));
  });

  test("shrinks tool results that grow when serialized down to the budget", () => {
    // JSON inside a string: every quote is escaped on the wire, so a result
    // capped by its own length is still larger than its allowance.
    const json = JSON.stringify(
      Array.from({ length: 400 }, (_, i) => ({ g: i, v: i * 7 })),
    );
    const messages = [
      msg("user", "Summarize the data"),
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "c1", toolName: "q", input: {} },
          { type: "tool-call", toolCallId: "c2", toolName: "q", input: {} },
        ],
      },
      {
        role: "tool",
        content: ["c1", "c2"].map((toolCallId) => ({
          type: "tool-result",
          toolCallId,
          toolName: "q",
          output: { type: "text", value: json },
        })),
      },
    ] as ModelMessage[];
    const maxTokens = 1000;

    const trimmed = trimMessagesToTokenLimit({ messages, maxTokens });

    const chars = trimmed.reduce(
      (sum, m) => sum + estimateModelMessageChars(m),
      0,
    );
    expect(chars).toBeLessThanOrEqual(maxTokens * 4);
    expect(JSON.stringify(trimmed)).toContain('"toolCallId":"c2"');
  });

  test("drops tool results orphaned by trimming their assistant tool call", () => {
    // The oldest (assistant tool-call) message gets dropped by the budget;
    // its tool-result message must go with it or providers reject the payload.
    const assistantToolCall = {
      role: "assistant",
      content: [
        { type: "text", text: "x".repeat(300) },
        {
          type: "tool-call",
          toolCallId: "call_1",
          toolName: "search",
          input: {},
        },
      ],
    } as ModelMessage;
    const toolResult = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_1",
          toolName: "search",
          output: { type: "text", value: "result" },
        },
      ],
    } as ModelMessage;
    const messages = [
      assistantToolCall,
      toolResult,
      msg("user", "z".repeat(100)),
    ];
    // 300-char budget: dropping the ~410-char assistant message brings the
    // total under budget while the small tool result itself survives — only
    // the orphan cleanup removes it.
    const result = trimMessagesToTokenLimit({ messages, maxTokens: 75 });
    expect(result.some((m) => m === assistantToolCall)).toBe(false);
    expect(
      result.some(
        (m) =>
          m.role === "tool" &&
          Array.isArray(m.content) &&
          m.content.some(
            (part) =>
              part.type === "tool-result" && part.toolCallId === "call_1",
          ),
      ),
    ).toBe(false);
    expect(result[result.length - 1].content).toBe("z".repeat(100));
  });

  test("drops an exchange whole and opens the kept history with a user turn", () => {
    const messages = [
      toolCall("call_1", "x".repeat(400)),
      toolResultMessage("call_1", "r1"),
      toolCall("call_2", "y"),
      toolResultMessage("call_2", "r2"),
    ];
    const result = trimMessagesToTokenLimit({ messages, maxTokens: 60 });

    expect(result.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(toolCallIds(result)).toEqual(["call_2", "call_2"]);
  });

  test("keeps the task a mid-turn tool round serves, dropping older rounds first", () => {
    const task = msg("user", "task");
    const messages = [
      msg("user", "o".repeat(400)),
      msg("assistant", "done"),
      task,
      toolCall("call_1", "x".repeat(400)),
      toolResultMessage("call_1", "r1"),
      toolCall("call_2", "y"),
      toolResultMessage("call_2", "r2"),
    ];
    const result = trimMessagesToTokenLimit({ messages, maxTokens: 120 });

    expect(result.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
    ]);
    expect(result[1]).toBe(task);
    expect(toolCallIds(result)).toEqual(["call_2", "call_2"]);
  });

  test.for([
    { request: "task", kept: true },
    { request: "t".repeat(3800), kept: false },
  ])(
    "shrinks the round's results to keep its request unless the request crowds them out ($request.length chars)",
    ({ request, kept }) => {
      const task = msg("user", request);
      const messages = [
        task,
        toolCall("call_1", "look"),
        toolResultMessage("call_1", "r".repeat(10_000)),
      ];
      const result = trimMessagesToTokenLimit({ messages, maxTokens: 1000 });

      expect(result.includes(task)).toBe(kept);
      expect(toolCallIds(result)).toEqual(["call_1", "call_1"]);
      expect(
        result.reduce((sum, m) => sum + JSON.stringify(m.content).length, 0),
      ).toBeLessThanOrEqual(1000 * 4);
    },
  );

  test("marks a truncated failed tool result as an error", () => {
    const failed = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_1",
          toolName: "search",
          output: { type: "error-text", value: "e".repeat(400) },
        },
      ],
    } as ModelMessage;
    const [capped] = capToolResultOutputs([failed], 100);

    expect(capped.content).toEqual([
      expect.objectContaining({
        output: expect.objectContaining({ type: "error-text" }),
      }),
    ]);
  });

  test("shrinks the newest tool results instead of orphaning their call", () => {
    const messages = [
      msg("user", "task"),
      toolCall("call_1", "look"),
      toolResultMessage("call_1", "r".repeat(4000)),
    ];
    const result = trimMessagesToTokenLimit({ messages, maxTokens: 300 });

    expect(toolCallIds(result)).toEqual(["call_1", "call_1"]);
    expect(
      result.reduce((sum, m) => sum + JSON.stringify(m.content).length, 0),
    ).toBeLessThanOrEqual(300 * 4);
  });

  test("keeps a call that had no result before trimming", () => {
    // A call awaiting approval has no result yet; trimming must not drop it.
    const pending = toolCall("call_pending", "approve me");
    const messages = [msg("user", "x".repeat(400)), msg("user", "go"), pending];
    const result = trimMessagesToTokenLimit({ messages, maxTokens: 60 });

    expect(result.at(-1)).toBe(pending);
  });

  test("counts an inline image at its token estimate, not its base64 size", () => {
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: "what is this?" },
          {
            type: "image",
            image: "A".repeat(400_000),
            mediaType: "image/png",
          },
        ],
      } as ModelMessage,
    ];
    // ~1.6k tokens for the image fits a 10k-token budget untouched.
    expect(trimMessagesToTokenLimit({ messages, maxTokens: 10_000 })).toBe(
      messages,
    );
  });

  test("never returns undefined entries when only system messages exist", () => {
    const messages = [
      msg("system", "x".repeat(200)),
      msg("system", "y".repeat(200)),
    ];
    const result = trimMessagesToTokenLimit({ messages, maxTokens: 5 });
    expect(result.every((m) => m !== undefined)).toBe(true);
  });
});

function toolCall(toolCallId: string, text: string): ModelMessage {
  return {
    role: "assistant",
    content: [
      { type: "text", text },
      { type: "tool-call", toolCallId, toolName: "search", input: {} },
    ],
  };
}

function toolResultMessage(toolCallId: string, value: string): ModelMessage {
  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId,
        toolName: "search",
        output: { type: "text", value },
      },
    ],
  };
}

function toolCallIds(messages: ModelMessage[]): string[] {
  return messages.flatMap((m) =>
    Array.isArray(m.content)
      ? m.content.flatMap((part) =>
          part.type === "tool-call" || part.type === "tool-result"
            ? [part.toolCallId]
            : [],
        )
      : [],
  );
}
