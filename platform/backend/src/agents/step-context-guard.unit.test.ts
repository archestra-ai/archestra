import type { ModelMessage } from "ai";
import { describe, expect, test, vi } from "vitest";
import { DEFAULT_TOOL_RESULT_CONTEXT_BYTES } from "@/utils/tool-result-cap";
import { createStepContextGuard } from "./step-context-guard";

type SummarizeParams = { transcript: string; previousSummary: string | null };

const toolResultMessage = (value: string, toolCallId = "call_1") =>
  ({
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId,
        toolName: "list_workflow_runs",
        output: { type: "text", value },
      },
    ],
  }) as ModelMessage;

const IMAGE_DATA = "A".repeat(400_000);

// What a tool that returned a picture hands to the model: text and media.
const imageResultMessage = (text: string) =>
  ({
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "call_1",
        toolName: "take_screenshot",
        output: {
          type: "content",
          value: [
            { type: "text", text },
            { type: "media", data: IMAGE_DATA, mediaType: "image/png" },
          ],
        },
      },
    ],
  }) as ModelMessage;

const assistantToolCall = (toolCallId = "call_1") =>
  ({
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId,
        toolName: "list_workflow_runs",
        input: { repo: "archestra" },
      },
    ],
  }) as ModelMessage;

// budget: floor(200 * 0.8) tokens * 4 chars = 640 chars; the keep window is
// 30% of that (~192 chars), so with 300-char turns only the last survives
// verbatim, everything earlier is compactable, and summary + suffix fit
// comfortably back under the budget.
const overBudgetMessages = (): ModelMessage[] => [
  { role: "user", content: "a".repeat(300) },
  { role: "assistant", content: "b".repeat(300) },
  { role: "user", content: "c".repeat(300) },
];

const largeStepMessages = (): ModelMessage[] => [
  { role: "user", content: "a".repeat(65_000) },
  { role: "assistant", content: "b".repeat(65_000) },
  { role: "user", content: "c".repeat(65_000) },
];

describe("createStepContextGuard — tool result capping", () => {
  test("caps an oversized tool result and keeps its toolCallId pairing", async () => {
    const guard = createStepContextGuard({ contextLength: null });
    const messages: ModelMessage[] = [
      { role: "user", content: "list the workflow runs" },
      toolResultMessage("x".repeat(400_000)),
    ];
    const { messages: result } = await guard({ messages });

    const toolMessage = result[1];
    expect(toolMessage.role).toBe("tool");
    const part = (toolMessage.content as Array<Record<string, unknown>>)[0];
    expect(part.toolCallId).toBe("call_1");
    const output = part.output as { type: string; value: string };
    expect(output.type).toBe("text");
    expect(output.value.length).toBeLessThan(110_000);
    expect(output.value).toContain("[tool result truncated");
  });

  test("leaves a text result at the cap intact, keeping its tail", async () => {
    const atCap = `${'"q"\n'.repeat(25_000)}[hook feedback] stop`.slice(
      -DEFAULT_TOOL_RESULT_CONTEXT_BYTES,
    );
    const messages: ModelMessage[] = [
      { role: "user", content: "list the workflow runs" },
      toolResultMessage(atCap),
    ];
    const guard = createStepContextGuard({ contextLength: null });
    expect((await guard({ messages })).messages).toBe(messages);
  });

  test("keeps an image larger than the text cap", async () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "take a screenshot" },
      assistantToolCall(),
      imageResultMessage("[Image]"),
    ];
    const guard = createStepContextGuard({ contextLength: null });
    expect((await guard({ messages })).messages).toBe(messages);
  });

  test("caps the text beside an image and keeps the image", async () => {
    const guard = createStepContextGuard({ contextLength: null });
    const { messages: result } = await guard({
      messages: [
        { role: "user", content: "take a screenshot" },
        assistantToolCall(),
        imageResultMessage("x".repeat(100_000)),
      ],
    });

    const [part] = result[2].content as Array<{
      output: { type: string; value: Array<Record<string, string>> };
    }>;
    expect(part.output.type).toBe("content");
    const [text, image] = part.output.value;
    expect(text.text).toContain("[tool result truncated: 100000 bytes");
    expect(text.text.length).toBeLessThan(
      DEFAULT_TOOL_RESULT_CONTEXT_BYTES + 200,
    );
    expect(image).toEqual({
      type: "media",
      data: IMAGE_DATA,
      mediaType: "image/png",
    });
  });

  test("returns the same array when nothing is oversized", async () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "hello" },
      toolResultMessage("small result"),
    ];
    const guard = createStepContextGuard({ contextLength: null });
    expect((await guard({ messages })).messages).toBe(messages);
  });

  test("leaves messages within the context-window budget unchanged", async () => {
    const messages: ModelMessage[] = [{ role: "user", content: "hi" }];
    const guard = createStepContextGuard({ contextLength: 100_000 });
    expect((await guard({ messages })).messages).toBe(messages);
  });
});

describe("createStepContextGuard — summarization compaction", () => {
  test("replaces the older prefix with a summary message", async () => {
    const summarize = vi.fn(
      async (_p: SummarizeParams): Promise<string | null> =>
        "the compact summary",
    );
    const guard = createStepContextGuard({
      contextLength: 200,
      summarizeTranscript: summarize,
    });
    const { messages: result } = await guard({
      messages: overBudgetMessages(),
    });

    expect(summarize).toHaveBeenCalledOnce();
    const call = summarize.mock.calls[0][0];
    expect(call.previousSummary).toBeNull();
    expect(call.transcript).toContain("a".repeat(300));

    expect(result[0].role).toBe("user");
    expect(result[0].content).toContain("the compact summary");
    expect(result[result.length - 1].content).toBe("c".repeat(300));
    // the summarized turns are gone from the step payload
    expect(result.some((m) => m.content === "a".repeat(300))).toBe(false);
  });

  test("cuts before the newest tool round when its results fill the recent suffix", async () => {
    const summarize = vi.fn(
      async (_p: SummarizeParams): Promise<string | null> => "older work",
    );
    const guard = createStepContextGuard({
      contextLength: 200,
      summarizeTranscript: summarize,
    });
    const round = [assistantToolCall(), toolResultMessage("r".repeat(300))];
    const { messages: result } = await guard({
      messages: [
        { role: "user", content: "a".repeat(300) },
        { role: "assistant", content: "b".repeat(300) },
        ...round,
      ],
    });

    expect(summarize).toHaveBeenCalledOnce();
    expect(result.slice(1)).toEqual(round);
  });

  test("memoizes the summary across steps and re-summarizes on further growth", async () => {
    const summarize = vi
      .fn(async (_p: SummarizeParams): Promise<string | null> => null)
      .mockResolvedValueOnce("summary v1")
      .mockResolvedValueOnce("summary v2");
    const guard = createStepContextGuard({
      contextLength: 200,
      summarizeTranscript: summarize,
    });

    const base = overBudgetMessages();
    await guard({ messages: base });
    expect(summarize).toHaveBeenCalledTimes(1);

    // next step appends a small message: memoized summary applies, no new call
    const grown = [...base, { role: "assistant", content: "ok" } as const];
    const { messages: second } = await guard({ messages: grown });
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(second[0].content).toContain("summary v1");
    expect(second[second.length - 1].content).toBe("ok");

    // the run keeps growing past the budget again: re-summarize, feeding the
    // previous summary in
    const grownFurther: ModelMessage[] = [
      ...grown,
      { role: "user", content: "d".repeat(300) },
      { role: "assistant", content: "e".repeat(300) },
    ];
    const { messages: third } = await guard({ messages: grownFurther });
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(summarize.mock.calls[1][0].previousSummary).toBe("summary v1");
    expect(third[0].content).toContain("summary v2");
  });

  test("falls back to deterministic trimming when the summarizer returns null, and stays disabled", async () => {
    const summarize = vi.fn(
      async (_p: SummarizeParams): Promise<string | null> => null,
    );
    const guard = createStepContextGuard({
      contextLength: 200,
      summarizeTranscript: summarize,
    });

    const { messages: result } = await guard({
      messages: overBudgetMessages(),
    });
    expect(result[0].role).toBe("system");
    expect(result[0].content).toContain("trimmed");
    expect(result.some((m) => m.content === "a".repeat(300))).toBe(false);
    expect(result[result.length - 1].content).toBe("c".repeat(300));

    await guard({ messages: overBudgetMessages() });
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  test("falls back to deterministic trimming when the summarizer throws", async () => {
    const guard = createStepContextGuard({
      contextLength: 200,
      summarizeTranscript: async () => {
        throw new Error("provider exploded");
      },
    });
    const { messages: result } = await guard({
      messages: overBudgetMessages(),
    });
    expect(result[0].role).toBe("system");
    expect(result[0].content).toContain("trimmed");
  });

  test("trims when no summarizer and no model are available", async () => {
    const guard = createStepContextGuard({ contextLength: 200 });
    const { messages: result } = await guard({
      messages: overBudgetMessages(),
    });
    expect(result[0].role).toBe("system");
    expect(result[0].content).toContain("trimmed");
  });

  test("ignores a stale memoized summary when the step messages no longer cover its boundary", async () => {
    const summarize = vi.fn(
      async (_p: SummarizeParams): Promise<string | null> => "stale summary",
    );
    const guard = createStepContextGuard({
      contextLength: 200,
      summarizeTranscript: summarize,
    });

    // first step compacts, memoizing a boundary index of 2
    await guard({ messages: overBudgetMessages() });
    expect(summarize).toHaveBeenCalledTimes(1);

    // a rebuilt, shorter message list breaks the append-only assumption; the
    // stale summary must be ignored rather than sliced past the array's end
    const rebuilt: ModelMessage[] = [{ role: "user", content: "fresh start" }];
    const { messages: result } = await guard({ messages: rebuilt });
    expect(result).toBe(rebuilt);
  });

  test("never starts the kept suffix on a tool message (pairs stay together)", async () => {
    const summarize = vi.fn(
      async (_p: SummarizeParams): Promise<string | null> => "sum",
    );
    const guard = createStepContextGuard({
      contextLength: 200,
      summarizeTranscript: summarize,
    });
    // the keep window (~192 chars) would naturally cut between the tool call
    // and its result; the boundary must advance so the pair lands wholly in
    // the summarized prefix.
    const messages: ModelMessage[] = [
      { role: "user", content: "u".repeat(600) },
      assistantToolCall(),
      toolResultMessage("r".repeat(60)),
      { role: "assistant", content: "done" },
    ];
    const { messages: result } = await guard({ messages });

    expect(summarize).toHaveBeenCalledOnce();
    const firstToolIndex = result.findIndex((m) => m.role === "tool");
    const assistantCallKept = result.some(
      (m) =>
        m.role === "assistant" &&
        Array.isArray(m.content) &&
        m.content.some((part) => part.type === "tool-call"),
    );
    // either the pair was summarized away together, or both sides survive
    expect(firstToolIndex === -1 || assistantCallKept).toBe(true);
    if (firstToolIndex !== -1) {
      expect(result[firstToolIndex - 1]?.role).toBe("assistant");
    }
  });

  test("summarizes remedy calls without the offers, receipts and signatures the proxy wrote", async () => {
    const summarize = vi.fn(
      async (_p: SummarizeParams): Promise<string | null> => "sum",
    );
    const guard = createStepContextGuard({
      contextLength: 200,
      summarizeTranscript: summarize,
    });
    const call = (toolCallId: string, toolName: string, input: object) =>
      ({
        role: "assistant",
        content: [{ type: "tool-call", toolCallId, toolName, input }],
      }) as ModelMessage;
    await guard({
      messages: [
        { role: "user", content: "u".repeat(600) },
        call("call_notice", "archestra__get_remedy_plans", {
          tool: "read_file",
          arguments: { path: "/srv/report.txt" },
          ruling: "Blocked: the file is outside the workspace.",
          notice: { v: 1, call_id: "call_notice" },
          offers: ["eyJhbGciOiJIUzI1NiJ9.offer.signature"],
        }),
        call("call_remedy", "mcp__gw__archestra__execute_remedy_plan", {
          offer_id: "offer-1",
          plan: { kind: "allow_once" },
          execution: { call_id: "call_remedy" },
          protected: "eyJhbGciOiJIUzI1NiJ9",
          payload: "receipt-payload",
          signature: "receipt-signature",
        }),
        call("call_question", "archestra__ask_user", {
          question: "Approve the plan?",
          remedy_offers: ["eyJhbGciOiJIUzI1NiJ9.question.signature"],
        }),
        { role: "user", content: "v".repeat(300) },
      ],
    });

    const { transcript } = summarize.mock.calls[0][0];
    expect(transcript).toContain("/srv/report.txt");
    expect(transcript).toContain("Blocked: the file is outside the workspace.");
    expect(transcript).toContain('"offer_id":"offer-1"');
    expect(transcript).toContain("Approve the plan?");
    for (const written of [
      "eyJhbGciOiJIUzI1NiJ9",
      '"notice"',
      '"execution"',
      "receipt-payload",
      "receipt-signature",
    ]) {
      expect(transcript).not.toContain(written);
    }
  });
});

describe("createStepContextGuard — transcript tool outputs", () => {
  test.for([
    { mode: undefined, carriesOutput: false },
    { mode: "withheld" as const, carriesOutput: false },
    { mode: "included" as const, carriesOutput: true },
  ])(
    "a $mode transcript carries the tool output: $carriesOutput",
    async ({ mode, carriesOutput }) => {
      const summarizeTranscript = vi.fn(
        async (_p: SummarizeParams): Promise<string | null> => "summary",
      );
      const guard = createStepContextGuard({
        contextLength: 200,
        summarizeTranscript,
        ...(mode && { transcriptToolOutput: async () => mode }),
      });
      await guard({
        messages: [
          { role: "user", content: "u".repeat(600) },
          assistantToolCall(),
          toolResultMessage("run 7 failed on step deploy"),
          { role: "user", content: "v".repeat(300) },
        ],
      });

      const { transcript } = summarizeTranscript.mock.calls[0][0];
      expect(transcript).toContain('"repo":"archestra"');
      expect(transcript.includes("run 7 failed on step deploy")).toBe(
        carriesOutput,
      );
    },
  );
});

describe("createStepContextGuard — prompt cache breakpoint", () => {
  const promptCache = {
    provider: "anthropic",
    model: "claude-haiku-4-5",
    anthropicNativeEndpoint: true,
  };

  // null skips the context-window check; 100_000 keeps these steps within
  // budget, which is the path of a run whose model has a known context length.
  test.each([null, 100_000])(
    "moves the breakpoint to the newest message of each step (context length %s)",
    async (contextLength) => {
      const guard = createStepContextGuard({ contextLength, promptCache });
      const firstStep: ModelMessage[] = [
        { role: "user", content: "list the workflow runs" },
        assistantToolCall("call_1"),
        toolResultMessage("run 1", "call_1"),
      ];
      const { messages: first } = await guard({ messages: firstStep });
      expect(anthropicCacheControl(first[2])).toEqual({ type: "ephemeral" });

      // The SDK passes the loop's own unmarked messages to the next step.
      const { messages: second } = await guard({
        messages: [
          ...firstStep,
          assistantToolCall("call_2"),
          toolResultMessage("run 2", "call_2"),
        ],
      });
      expect(anthropicCacheControl(second[4])).toEqual({ type: "ephemeral" });
      expect(second.slice(0, 4).map(anthropicCacheControl)).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
    },
  );

  test("marks the newest message of a compacted view", async () => {
    const guard = createStepContextGuard({
      contextLength: 200,
      summarizeTranscript: async () => "the compact summary",
      promptCache,
    });
    const { messages: result } = await guard({
      messages: overBudgetMessages(),
    });

    expect(result[0].content).toContain("the compact summary");
    expect(anthropicCacheControl(result.at(-1))).toEqual({
      type: "ephemeral",
    });
  });

  test("adds no breakpoint to a trimmed view", async () => {
    // As the run grows, trimming usually drops more of the oldest messages, so
    // a cache entry written for this view would rarely be read.
    const guard = createStepContextGuard({ contextLength: 200, promptCache });
    const { messages: result } = await guard({
      messages: overBudgetMessages(),
    });

    expect(result[0].content).toContain("trimmed");
    expect(result.map(anthropicCacheControl).filter(Boolean)).toEqual([]);
  });
});

describe("createStepContextGuard — in-context summaries", () => {
  type InContextParams = {
    messages: ModelMessage[];
    hasPreviousSummary: boolean;
  };

  test("sends the whole step view, the cached prefix, when it leaves room", async () => {
    const summarizeMessages = vi.fn(
      async (_p: InContextParams): Promise<string | null> => "in context",
    );
    // budget 192k chars; the window left after the summary request's
    // instruction and reply is 199,232 chars: the 195k-char view is over the
    // budget but still fits the window.
    const messages = largeStepMessages();
    const guard = createStepContextGuard({
      contextLength: 60_000,
      summarizeMessages,
    });
    const { messages: result } = await guard({ messages });

    expect(summarizeMessages).toHaveBeenCalledWith({
      messages,
      hasPreviousSummary: false,
    });
    expect(result.map((m) => m.content)).toEqual([
      expect.stringContaining("in context"),
      "c".repeat(65_000),
    ]);
  });

  test("sends the prefix when the summary request's tools leave no room for the view", async () => {
    const summarizeMessages = vi.fn(
      async (_p: InContextParams): Promise<string | null> => "in context",
    );
    const messages = largeStepMessages();
    const guard = createStepContextGuard({
      contextLength: 60_000,
      toolTokens: 2_000,
      summarizeMessages,
    });
    await guard({ messages });

    expect(summarizeMessages.mock.calls[0][0].messages).toEqual(
      messages.slice(0, 2),
    );
  });

  test("sends only the summarized prefix when the whole view would not fit", async () => {
    const summarizeMessages = vi.fn(
      async (_p: InContextParams): Promise<string | null> => "in context",
    );
    const messages = overBudgetMessages();
    const guard = createStepContextGuard({
      contextLength: 200,
      summarizeMessages,
    });
    await guard({ messages });

    expect(summarizeMessages.mock.calls[0][0].messages).toEqual(
      messages.slice(0, 2),
    );
  });

  test("trims when the in-context summary fails", async () => {
    const summarizeMessages = vi.fn(
      async (_p: InContextParams): Promise<string | null> => null,
    );
    const guard = createStepContextGuard({
      contextLength: 200,
      summarizeMessages,
    });
    const { messages: result } = await guard({
      messages: overBudgetMessages(),
    });

    expect(result.some((m) => m.content === "a".repeat(300))).toBe(false);
    expect(result.at(-1)?.content).toBe("c".repeat(300));
  });

  test.for([
    { failure: "returns no summary", summary: async () => null },
    {
      failure: "throws",
      summary: async (): Promise<string | null> => {
        throw new Error("provider rejected the tool history");
      },
    },
  ])(
    "summarizes a transcript when the in-context summary $failure",
    async ({ summary }) => {
      const summarizeTranscript = vi.fn(
        async (_p: SummarizeParams): Promise<string | null> =>
          "from transcript",
      );
      const guard = createStepContextGuard({
        contextLength: 200,
        summarizeMessages: summary,
        summarizeTranscript,
      });
      const { messages: result } = await guard({
        messages: overBudgetMessages(),
      });

      expect(summarizeTranscript).toHaveBeenCalledOnce();
      expect(result[0].content).toContain("from transcript");
      expect(result.at(-1)?.content).toBe("c".repeat(300));
    },
  );

  test("a cancelled run ends instead of trimming", async () => {
    const abort = new AbortController();
    const guard = createStepContextGuard({
      contextLength: 200,
      abortSignal: abort.signal,
      summarizeMessages: async () => {
        abort.abort();
        throw new Error("aborted");
      },
    });

    await expect(guard({ messages: overBudgetMessages() })).rejects.toThrow(
      "aborted",
    );
  });
});

describe("createStepContextGuard — budget", () => {
  test("counts an inline image at its token estimate, not its base64 size", async () => {
    const messages: ModelMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "what is in this picture?" },
          { type: "image", image: "A".repeat(400_000), mediaType: "image/png" },
        ],
      },
      assistantToolCall(),
      toolResultMessage("a cat"),
    ];
    const summarize = vi.fn(
      async (_p: SummarizeParams): Promise<string | null> => "summary",
    );
    const guard = createStepContextGuard({
      contextLength: 10_000,
      summarizeTranscript: summarize,
    });

    expect((await guard({ messages })).messages).toBe(messages);
    expect(summarize).not.toHaveBeenCalled();
  });

  test("counts an image in a tool result at its token estimate", async () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "take a screenshot" },
      assistantToolCall(),
      imageResultMessage("[Image]"),
    ];
    const summarize = vi.fn(
      async (_p: SummarizeParams): Promise<string | null> => "summary",
    );
    const guard = createStepContextGuard({
      contextLength: 10_000,
      summarizeTranscript: summarize,
    });

    expect((await guard({ messages })).messages).toBe(messages);
    expect(summarize).not.toHaveBeenCalled();
  });

  test("leaves the image out when the window has no room for it", async () => {
    const guard = createStepContextGuard({ contextLength: 1_000 });
    const { messages: result } = await guard({
      messages: [
        { role: "user", content: "take a screenshot" },
        assistantToolCall(),
        imageResultMessage("page title: Orders"),
      ],
    });

    const sent = JSON.stringify(result);
    expect(sent).toContain("take a screenshot");
    expect(sent).toContain('"toolCallId":"call_1"');
    expect(sent).toContain("page title: Orders");
    expect(sent).toContain("1 attachment omitted");
    expect(sent).not.toContain("AAAA");
  });

  test("reserves room for tool definitions and the reply", async () => {
    const summarize = vi.fn(
      async (_p: SummarizeParams): Promise<string | null> => "summary",
    );
    const messages = overBudgetMessages();
    // 900 chars fit 800 tokens, but not the 100 left after the reservation.
    const unreserved = createStepContextGuard({
      contextLength: 1_000,
      summarizeTranscript: summarize,
    });
    expect((await unreserved({ messages })).messages).toBe(messages);

    const reserved = createStepContextGuard({
      contextLength: 1_000,
      toolTokens: 300,
      replyTokens: 400,
      summarizeTranscript: summarize,
    });
    await reserved({ messages });
    expect(summarize).toHaveBeenCalledOnce();
  });
});

describe("createStepContextGuard — measured token density", () => {
  // Two tool rounds of 1,000 characters each. With the default estimate of 4
  // characters per token they are ~500 tokens, well inside the budget.
  const toolRounds = (): ModelMessage[] => [
    { role: "user", content: "summarize the data" },
    assistantToolCall("call_1"),
    toolResultMessage("1".repeat(1000), "call_1"),
    assistantToolCall("call_2"),
    toolResultMessage("2".repeat(1000), "call_2"),
  ];
  // budget: floor(1000 * 0.8) = 800 tokens.
  const guardFor = () => createStepContextGuard({ contextLength: 1000 });
  const stepsReporting = (...inputTokens: number[]) =>
    inputTokens.map((tokens) => ({ usage: { inputTokens: tokens } }));

  test("keeps the messages when no usage has been reported", async () => {
    const messages = toolRounds();
    const { messages: result } = await guardFor()({ messages });

    expect(result).toEqual(messages);
  });

  test("trims a run whose reported usage shows its tool results are token-dense", async () => {
    const messages = toolRounds();
    // The first round cost 600 tokens for ~1,150 characters: under 2 characters
    // per token, so the two rounds are ~1,200 tokens, over the budget.
    const { messages: result } = await guardFor()({
      messages,
      steps: stepsReporting(50, 650),
    });

    expect(JSON.stringify(result).length).toBeLessThan(
      JSON.stringify(messages).length,
    );
    expect(JSON.stringify(result)).toContain("trimmed to fit");
  });

  test("ignores usage that did not grow between the two steps", async () => {
    const messages = toolRounds();
    const { messages: result } = await guardFor()({
      messages,
      steps: stepsReporting(650, 650),
    });

    expect(result).toEqual(messages);
  });
});

describe("createStepContextGuard — parallel tool results", () => {
  test("results finished out of order reach the model in call order, the breakpoint on the last", async () => {
    const guard = createStepContextGuard({
      contextLength: null,
      promptCache: {
        provider: "openrouter",
        model: "anthropic/claude-haiku-4.5",
        anthropicNativeEndpoint: false,
      },
    });
    const call = (toolCallId: string) => ({
      type: "tool-call" as const,
      toolCallId,
      toolName: "agent__self",
      input: {},
    });
    const result = (toolCallId: string) => ({
      type: "tool-result" as const,
      toolCallId,
      toolName: "agent__self",
      output: { type: "text" as const, value: toolCallId },
    });

    const { messages } = await guard({
      messages: [
        { role: "user", content: "review all three" },
        { role: "assistant", content: [call("a"), call("b"), call("c")] },
        { role: "tool", content: [result("c"), result("a"), result("b")] },
      ],
    });

    const results = messages[2]?.content;
    if (!Array.isArray(results)) throw new Error("expected tool parts");
    expect(
      results.map((part) =>
        part.type === "tool-result"
          ? [part.toolCallId, part.providerOptions !== undefined]
          : null,
      ),
    ).toEqual([
      ["a", false],
      ["b", false],
      ["c", true],
    ]);
  });
});

function anthropicCacheControl(message: ModelMessage | undefined) {
  return (
    message?.providerOptions as
      | { anthropic?: { cacheControl?: unknown } }
      | undefined
  )?.anthropic?.cacheControl;
}
