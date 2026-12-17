import { jsonSchema, type ModelMessage, tool } from "ai";
import { asc, eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { describe, expect, test } from "vitest";
import { createDirectLLMModel } from "@/clients/llm-client";
import db, { schema } from "@/database";
import { InteractionModel } from "@/models";
import { useMswServer } from "@/test/msw";
import { dreamerChatTurn } from "./dreamer-llm";

const BASE_URL = "https://llm.test/v1";
const MODEL = "dreamer-model";
const SECRET = "what the person did in the session";
const server = useMswServer();

describe("dreamerChatTurn", () => {
  test("retries a provider 500 as a new attempt, one redacted row each", async () => {
    const provider = serveAnswers(
      () => HttpResponse.json({ error: { message: "down" } }, { status: 500 }),
      () => completion({ content: "answer" }),
    );

    const turn = await dreamerChatTurn(turnParams([userMessage()]));

    expect(turn.content).toBe("answer");
    expect(provider.bodies).toHaveLength(2);
    const rows = await dreamerRows();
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

    const turn = await dreamerChatTurn(turnParams([userMessage()]));

    expect(turn.finishReason).toBe("length");
    const [row] = await dreamerRows();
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

    const turn = await dreamerChatTurn(turnParams([userMessage()]));

    expect(turn).toMatchObject({ content: "answer", finishReason: "stop" });
    expect(provider.bodies).toHaveLength(2);
    // The failed answer was billed: its row keeps its tokens.
    expect(
      (await dreamerRows()).map(({ failed, inputTokens, outputTokens }) => ({
        failed,
        inputTokens,
        outputTokens,
      })),
    ).toEqual([
      { failed: true, inputTokens: 10, outputTokens: 5 },
      { failed: false, inputTokens: 10, outputTokens: 5 },
    ]);

    server.resetHandlers();
    // A reason the SDK does not know reads as `other`: no normal stop either.
    serveAnswers(ended("error"), ended("eos_unknown"), ended("error"));
    await expect(
      dreamerChatTurn(turnParams([userMessage()])),
    ).rejects.toThrow();
    expect((await dreamerRows()).map(({ failed }) => failed)).toEqual([
      true,
      false,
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

    const first = await dreamerChatTurn({
      ...turnParams([userMessage()]),
      tools,
    });
    expect(first.toolCalls).toEqual([
      { toolCallId: "call-1", toolName: "read_file", input: { path: "a.md" } },
    ]);
    const second = await dreamerChatTurn({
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
    const rows = await dreamerRows();
    expect(rows.map(({ id }) => id)).toEqual([
      first.attemptId,
      second.attemptId,
    ]);
    expect(rows.every(({ failed }) => failed === false)).toBe(true);
  });

  test.each([
    {
      provider: "openrouter" as const,
      modelName: "anthropic/claude-sonnet-4.5",
      marked: true,
    },
    {
      provider: "openrouter" as const,
      modelName: "openai/gpt-5-mini",
      marked: false,
    },
    { provider: "openai" as const, modelName: MODEL, marked: false },
  ])(
    "$provider $modelName: cache markers on the system prompt and the newest message: $marked",
    async ({ provider, modelName, marked }) => {
      const served = serveAnswers(() => completion({ content: "answer" }));
      const history: ModelMessage[] = [
        userMessage(),
        { role: "assistant", content: "earlier answer" },
        { role: "user", content: "the newest message" },
      ];

      await dreamerChatTurn(turnParams(history, { provider, modelName }));

      const [body] = served.bodies;
      const markers = (message: Record<string, unknown>) =>
        JSON.stringify(message).includes('"cache_control"');
      const withMarker = body.messages.map(markers);
      expect(body.messages[0]).toMatchObject({ role: "system" });
      expect(withMarker[0]).toBe(marked);
      expect(withMarker.at(-1)).toBe(marked);
      if (!marked) expect(JSON.stringify(body)).not.toContain("cache_control");
      // The caller's history is left without markers.
      expect(JSON.stringify(history)).not.toContain("cache");
    },
  );

  test("a retried write of an attempt's row adds no row and calls no provider", async () => {
    const provider = serveAnswers(() =>
      HttpResponse.json({ error: { message: "bad" } }, { status: 400 }),
    );

    await expect(
      dreamerChatTurn(turnParams([userMessage()])),
    ).rejects.toMatchObject({ statusCode: 400 });
    const [row] = await dreamerRows();

    // The write of a commit that was not acknowledged, sent again.
    await InteractionModel.record(row);

    expect(provider.bodies).toHaveLength(1);
    const rows = await dreamerRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: row.id, failed: true });
  });
});

// === helpers ===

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
    provider: route.provider,
    model: createDirectLLMModel({
      provider: route.provider,
      apiKey: "test-key",
      modelName: route.modelName,
      baseUrl: BASE_URL,
    }),
    modelName: route.modelName,
    baseUrl: BASE_URL,
    system: "system",
    maxOutputTokens: undefined,
    abortSignal: new AbortController().signal,
    messages,
  };
}

async function dreamerRows() {
  return db
    .select()
    .from(schema.interactionsTable)
    .where(eq(schema.interactionsTable.source, "dreamer:run"))
    .orderBy(asc(schema.interactionsTable.id));
}
