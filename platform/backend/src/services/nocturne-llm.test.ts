import { createOpenAI } from "@ai-sdk/openai";
import { jsonSchema, type ModelMessage, tool } from "ai";
import { asc, eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { createDirectLLMModel } from "@/clients/llm-client";
import db, { schema } from "@/database";
import { InteractionModel, ModelModel } from "@/models";
import NocturneRunModel from "@/models/nocturne-run";
import { beforeEach, describe, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import { codexStreamResponse } from "@/test/openai-codex-backend";
import { type NocturneModelParams, nocturneChatTurn } from "./nocturne-llm";

const BASE_URL = "https://llm.test/v1";
const MODEL = "nocturne-model";
const CODEX_URL = "https://codex.test/backend-api/codex";
const CODEX_MODEL = "gpt-5";
const SECRET = "what the person did in the session";
const server = useMswServer();

/** The run every turn is for: it admits each provider attempt and counts it. */
let run: NocturneModelParams["run"];

beforeEach(async ({ makeOrganization }) => {
  const { id } = await NocturneRunModel.create({
    organizationId: (await makeOrganization()).id,
    startedByUserId: null,
    pipelineVersion: "test",
  });
  const claimed = await NocturneRunModel.claim(id);
  if (!claimed) throw new Error("the run was not claimed");
  run = { id, claim: claimed.claim, stage: "grouper" };
});

describe("nocturneChatTurn", () => {
  test("retries a provider 500 as a new attempt, one redacted row each", async () => {
    const provider = serveAnswers(
      () => HttpResponse.json({ error: { message: "down" } }, { status: 500 }),
      () => completion({ content: "answer" }),
    );

    const turn = await nocturneChatTurn(turnParams([userMessage()]));

    expect(turn.content).toBe("answer");
    expect(provider.bodies).toHaveLength(2);
    const rows = await nocturneRows();
    expect(rows.map(({ failed }) => failed)).toEqual([true, false]);
    expect(rows[1].id).toBe(turn.attemptId);
    expect(rows[1]).toMatchObject({ inputTokens: 10, outputTokens: 5 });
    for (const row of rows) {
      expect(JSON.stringify([row.request, row.response])).not.toContain(SECRET);
    }
  });

  test("an answer cut at the output limit says so, on the turn and its row", async () => {
    serveAnswers(() =>
      HttpResponse.json({
        id: "chatcmpl-test",
        object: "chat.completion",
        created: 0,
        model: MODEL,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "half an ans" },
            finish_reason: "length",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    );

    const turn = await nocturneChatTurn(turnParams([userMessage()]));

    expect(turn.finishReason).toBe("length");
    const [row] = await nocturneRows();
    expect(row.response).toMatchObject({
      choices: [expect.objectContaining({ finish_reason: "length" })],
    });
  });

  test("an answer the provider ended with an error is a failed attempt: retried, then thrown", async () => {
    const ended = (finish_reason: string) => () =>
      HttpResponse.json({
        id: "chatcmpl-test",
        object: "chat.completion",
        created: 0,
        model: MODEL,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "half an ans" },
            finish_reason,
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    const provider = serveAnswers(ended("error"), () =>
      completion({ content: "answer" }),
    );

    const turn = await nocturneChatTurn(turnParams([userMessage()]));

    expect(turn).toMatchObject({ content: "answer", finishReason: "stop" });
    expect(provider.bodies).toHaveLength(2);
    // The failed answer was billed: its row keeps its tokens.
    expect(
      (await nocturneRows()).map(({ failed, inputTokens, outputTokens }) => ({
        failed,
        inputTokens,
        outputTokens,
      })),
    ).toEqual([
      { failed: true, inputTokens: 10, outputTokens: 5 },
      { failed: false, inputTokens: 10, outputTokens: 5 },
    ]);

    server.resetHandlers();
    // A reason the SDK does not know reads as `other`: no normal stop either,
    // and surfaces the provider's raw finish reason for diagnosis.
    serveAnswers(
      ended("error"),
      ended("eos_unknown"),
      ended("error"),
      ended("error"),
      ended("eos_unknown"),
    );
    await expect(nocturneChatTurn(turnParams([userMessage()]))).rejects.toThrow(
      /finish reason "other" \(raw: "eos_unknown"\)/,
    );
    expect((await nocturneRows()).map(({ failed }) => failed)).toEqual([
      true,
      false,
      true,
      true,
      true,
      true,
      true,
    ]);
  });

  test("writes one row per provider attempt across a tool-call exchange", async () => {
    const provider = serveAnswers(
      () =>
        completion({
          tool_calls: [
            {
              id: "call-1",
              type: "function",
              function: { name: "read_file", arguments: '{"path":"a.md"}' },
            },
          ],
        }),
      () => completion({ content: "done" }),
    );
    const tools = {
      read_file: tool({
        inputSchema: jsonSchema<{ path: string }>({
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        }),
      }),
    };

    const first = await nocturneChatTurn({
      ...turnParams([userMessage()]),
      tools,
    });
    expect(first.toolCalls).toEqual([
      { toolCallId: "call-1", toolName: "read_file", input: { path: "a.md" } },
    ]);
    const second = await nocturneChatTurn({
      ...turnParams([
        userMessage(),
        ...first.providerMeta,
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call-1",
              toolName: "read_file",
              output: { type: "text", value: "file text" },
            },
          ],
        },
      ]),
      tools,
    });

    expect(second.content).toBe("done");
    // The assistant's tool call went back to the provider on the next turn.
    expect(provider.bodies[1].messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          tool_calls: [expect.objectContaining({ id: "call-1" })],
        }),
        expect.objectContaining({ role: "tool", tool_call_id: "call-1" }),
      ]),
    );
    const rows = await nocturneRows();
    expect(rows.map(({ id }) => id)).toEqual([
      first.attemptId,
      second.attemptId,
    ]);
    expect(rows.every(({ failed }) => failed === false)).toBe(true);
  });

  test("a ChatGPT subscription turn streams to the Codex backend; its tool call and encrypted reasoning go back on the next turn, uncached", async () => {
    const codex = serveCodex(
      () =>
        codexStreamResponse({
          model: CODEX_MODEL,
          output: [
            { type: "reasoning", id: "rs_1", encryptedContent: "sealed" },
            {
              type: "function_call",
              id: "fc_1",
              callId: "call-1",
              name: "read_file",
              arguments: '{"path":"a.md"}',
            },
          ],
        }),
      () =>
        codexStreamResponse({
          model: CODEX_MODEL,
          output: [{ type: "message", id: "msg_1", text: "done" }],
        }),
    );
    const tools = {
      read_file: tool({
        inputSchema: jsonSchema<{ path: string }>({
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        }),
      }),
    };

    const first = await nocturneChatTurn({
      ...codexTurnParams([userMessage()]),
      tools,
      cache: "system_and_last",
    });
    expect(first).toMatchObject({
      finishReason: "tool_calls",
      toolCalls: [
        {
          toolCallId: "call-1",
          toolName: "read_file",
          input: { path: "a.md" },
        },
      ],
    });
    const second = await nocturneChatTurn({
      ...codexTurnParams([
        userMessage(),
        ...first.providerMeta,
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call-1",
              toolName: "read_file",
              output: { type: "text", value: "file text" },
            },
          ],
        },
      ]),
      tools,
      cache: "system_and_last",
    });

    expect(second.content).toBe("done");
    for (const body of codex.bodies) {
      expect(body).toMatchObject({
        model: CODEX_MODEL,
        stream: true,
        store: false,
        include: ["reasoning.encrypted_content"],
        prompt_cache_key: "session-1",
      });
      expect(body).not.toHaveProperty("max_output_tokens");
      expect(body.input[0]).toMatchObject({ role: "developer" });
      expect(JSON.stringify(body)).not.toContain("cache_control");
    }
    // Nothing is stored on the backend: the next turn carries the reasoning
    // and the call themselves, never a reference to them.
    const sent = codex.bodies[1].input;
    expect(sent.map(({ type }) => type)).not.toContain("item_reference");
    expect(sent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "reasoning",
          encrypted_content: "sealed",
        }),
        expect.objectContaining({ type: "function_call", call_id: "call-1" }),
        expect.objectContaining({
          type: "function_call_output",
          call_id: "call-1",
        }),
      ]),
    );
    const rows = await nocturneRows();
    expect(rows.map(({ id }) => id)).toEqual([
      first.attemptId,
      second.attemptId,
    ]);
    expect(rows[1]).toMatchObject({
      failed: false,
      inputTokens: 10,
      outputTokens: 5,
    });
  });

  test("a Codex backend 429 is retried as a new attempt, with its status on the failed row", async () => {
    const codex = serveCodex(
      () =>
        HttpResponse.json({ error: { message: "slow down" } }, { status: 429 }),
      () =>
        codexStreamResponse({
          model: CODEX_MODEL,
          output: [{ type: "message", id: "msg_1", text: "answer" }],
        }),
    );

    const turn = await nocturneChatTurn(codexTurnParams([userMessage()]));

    expect(turn.content).toBe("answer");
    expect(codex.bodies).toHaveLength(2);
    const rows = await nocturneRows();
    expect(rows.map(({ failed }) => failed)).toEqual([true, false]);
    expect(rows[0].response).toEqual({
      error: "The model provider answered with HTTP 429.",
    });
  });

  test.each([
    {
      provider: "openrouter" as const,
      modelName: "anthropic/claude-sonnet-4.5",
      cache: "system_and_last" as const,
      marked: [true, false, false, true],
    },
    // A one-shot stage (Miner, Grouper): its instructions, not its data.
    {
      provider: "openrouter" as const,
      modelName: "anthropic/claude-sonnet-4.5",
      cache: "system" as const,
      marked: [true, false, false, false],
    },
    {
      provider: "openrouter" as const,
      modelName: "anthropic/claude-sonnet-4.5",
      cache: "none" as const,
      marked: [false, false, false, false],
    },
    {
      provider: "openrouter" as const,
      modelName: "openai/gpt-5-mini",
      cache: "system_and_last" as const,
      marked: [false, false, false, false],
    },
    {
      provider: "openai" as const,
      modelName: MODEL,
      cache: "system_and_last" as const,
      marked: [false, false, false, false],
    },
    {
      provider: "openai" as const,
      modelName: MODEL,
      cache: "system" as const,
      marked: [false, false, false, false],
    },
  ])(
    "$provider $modelName, $cache: cache markers $marked",
    async ({ provider, modelName, cache, marked }) => {
      const served = serveAnswers(() => completion({ content: "answer" }));
      const history: ModelMessage[] = [
        userMessage(),
        { role: "assistant", content: "earlier answer" },
        { role: "user", content: "the newest message" },
      ];

      await nocturneChatTurn({
        ...turnParams(history, { provider, modelName }),
        cache,
      });

      const [body] = served.bodies;
      expect(body.messages.map(({ role }) => role)).toEqual([
        "system",
        "user",
        "assistant",
        "user",
      ]);
      expect(
        body.messages.map((message) =>
          JSON.stringify(message).includes('"cache_control"'),
        ),
      ).toEqual(marked);
      // The caller's history is left without markers.
      expect(JSON.stringify(history)).not.toContain("cache");
    },
  );

  test("a Curator turn on Anthropic caches at the 5-minute TTL; its row keeps cache tokens apart and costs them", async () => {
    await ModelModel.create({
      externalId: `anthropic/${CLAUDE}`,
      provider: "anthropic",
      modelId: CLAUDE,
      inputModalities: null,
      outputModalities: null,
      customPricePerMillionInput: "3.00",
      customPricePerMillionOutput: "15.00",
      customPricePerMillionCacheRead: "0.30",
      customPricePerMillionCacheWrite: "3.75",
    });
    const served = serveAnthropic({ read: 1_000_000, write5m: 200_000 });
    const history: ModelMessage[] = [
      userMessage(),
      { role: "assistant", content: "earlier answer" },
      { role: "user", content: "the newest message" },
    ];

    const turn = await nocturneChatTurn({
      ...anthropicTurnParams(history),
      cache: "system_and_last",
    });

    const [body] = served.bodies;
    const markers = [
      ...body.system,
      ...body.messages.flatMap(({ content }) => content),
    ].flatMap(({ cache_control }) => (cache_control ? [cache_control] : []));
    // The system prompt and the last message, at the 5-minute TTL even on a
    // model that takes the 1-hour one.
    expect(markers).toEqual([{ type: "ephemeral" }, { type: "ephemeral" }]);
    expect(body.system.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
    expect(
      body.messages.map(({ content }) =>
        content.some(({ cache_control }) => cache_control !== undefined),
      ),
    ).toEqual([false, false, true]);
    // The turn reports the whole prompt; the row splits it as the proxy does.
    expect(turn.usage).toEqual({ inputTokens: 1_200_010, outputTokens: 5 });
    const [row] = await nocturneRows();
    expect(row).toMatchObject({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 200_000,
      cacheWrite1hTokens: 0,
      // 10 * 3 + 5 * 15 per MTok, 1M read at 0.30, 200k written at 3.75.
      cost: "1.0501050000",
    });
  });

  test("1-hour cache writes the provider reports are stored and priced apart", async () => {
    await ModelModel.create({
      externalId: `anthropic/${CLAUDE}`,
      provider: "anthropic",
      modelId: CLAUDE,
      inputModalities: null,
      outputModalities: null,
      customPricePerMillionInput: "3.00",
      customPricePerMillionOutput: "15.00",
      customPricePerMillionCacheRead: "0.30",
      customPricePerMillionCacheWrite: "3.75",
    });
    serveAnthropic({ read: 0, write5m: 0, write1h: 200_000 });

    await nocturneChatTurn(anthropicTurnParams([userMessage()]));

    const [row] = await nocturneRows();
    expect(row).toMatchObject({
      inputTokens: 10,
      cacheWriteTokens: 200_000,
      cacheWrite1hTokens: 200_000,
      // 200k written at twice the input price, not at the 5-minute 3.75.
      cost: "1.2001050000",
    });
  });

  test("a retried write of an attempt's row adds no row and calls no provider", async () => {
    const provider = serveAnswers(() =>
      HttpResponse.json({ error: { message: "bad" } }, { status: 400 }),
    );

    await expect(
      nocturneChatTurn(turnParams([userMessage()])),
    ).rejects.toMatchObject({ cause: { statusCode: 400 } });
    const [row] = await nocturneRows();

    // The write of a commit that was not acknowledged, sent again.
    await InteractionModel.record(row);

    expect(provider.bodies).toHaveLength(1);
    const rows = await nocturneRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: row.id, failed: true });
  });
});

// === helpers ===

const CLAUDE = "claude-sonnet-4-5";

type AnthropicBody = {
  system: Array<{ cache_control?: unknown }>;
  messages: Array<{ content: Array<{ cache_control?: unknown }> }>;
};

/** Anthropic's Messages API, answering with the cache usage given. */
function serveAnthropic(usage: {
  read: number;
  write5m: number;
  write1h?: number;
}) {
  const bodies: AnthropicBody[] = [];
  const write1h = usage.write1h ?? 0;
  server.use(
    // The client adds the API version to an Anthropic base URL.
    http.post(`${BASE_URL}/v1/messages`, async ({ request }) => {
      bodies.push((await request.json()) as AnthropicBody);
      return HttpResponse.json({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: CLAUDE,
        content: [{ type: "text", text: "answer" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: usage.read,
          cache_creation_input_tokens: usage.write5m + write1h,
          cache_creation: {
            ephemeral_5m_input_tokens: usage.write5m,
            ephemeral_1h_input_tokens: write1h,
          },
        },
      });
    }),
  );
  return { bodies };
}

function anthropicTurnParams(messages: ModelMessage[]) {
  return {
    ...turnParams(messages),
    provider: "anthropic" as const,
    model: createDirectLLMModel({
      provider: "anthropic",
      apiKey: "test-key",
      modelName: CLAUDE,
      baseUrl: BASE_URL,
    }),
    modelName: CLAUDE,
  };
}

type ProviderBody = { messages: Array<Record<string, unknown>> };

/** The provider, giving the answers in order, one per request. */
function serveAnswers(...answers: Array<() => Response>) {
  const bodies: ProviderBody[] = [];
  server.use(
    http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
      bodies.push((await request.json()) as ProviderBody);
      const answer = answers[bodies.length - 1];
      if (!answer) throw new Error("unexpected provider request");
      return answer();
    }),
  );
  return { bodies };
}

function completion(message: {
  content?: string;
  tool_calls?: Array<Record<string, unknown>>;
}) {
  return HttpResponse.json({
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: MODEL,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: null, ...message },
        finish_reason: message.tool_calls ? "tool_calls" : "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

function userMessage(): ModelMessage {
  return { role: "user", content: SECRET };
}

function turnParams(
  messages: ModelMessage[],
  route: { provider: "openai" | "openrouter"; modelName: string } = {
    provider: "openai",
    modelName: MODEL,
  },
) {
  return {
    source: "dreamer:run" as const,
    run,
    provider: route.provider,
    model: createDirectLLMModel({
      provider: route.provider,
      apiKey: "test-key",
      modelName: route.modelName,
      baseUrl: BASE_URL,
    }),
    modelName: route.modelName,
    route: {
      kind: "direct" as const,
      baseUrl: BASE_URL,
      maxOutputTokens: undefined,
    },
    system: "system",
    abortSignal: new AbortController().signal,
    messages,
    cache: "none" as const,
  };
}

/**
 * A turn on a ChatGPT subscription's route. The subscription's own fetch
 * (tokens, ChatGPT headers) is the Miner's test's; this is the turn.
 */
function codexTurnParams(messages: ModelMessage[]) {
  return {
    source: "dreamer:run" as const,
    run,
    provider: "openai" as const,
    model: createOpenAI({ apiKey: "test-key", baseURL: CODEX_URL }).responses(
      CODEX_MODEL,
    ),
    modelName: CODEX_MODEL,
    route: { kind: "chatgpt" as const, session: "session-1" },
    system: "system",
    abortSignal: new AbortController().signal,
    messages,
    cache: "none" as const,
  };
}

type CodexBody = Record<string, unknown> & {
  input: Array<Record<string, unknown>>;
};

/** The Codex backend, giving the answers in order, one per request. */
function serveCodex(...answers: Array<() => Response>) {
  const bodies: CodexBody[] = [];
  server.use(
    http.post(`${CODEX_URL}/responses`, async ({ request }) => {
      bodies.push((await request.json()) as CodexBody);
      const answer = answers[bodies.length - 1];
      if (!answer) throw new Error("an unexpected Codex request");
      return answer();
    }),
  );
  return { bodies };
}

async function nocturneRows() {
  return db
    .select()
    .from(schema.interactionsTable)
    .where(eq(schema.interactionsTable.source, "dreamer:run"))
    .orderBy(asc(schema.interactionsTable.id));
}
