import AnthropicSDK from "@anthropic-ai/sdk";
import { EventStreamCodec } from "@smithy/eventstream-codec";
import { fromUtf8, toUtf8 } from "@smithy/util-utf8";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, test, vi } from "vitest";
import { BedrockClient } from "@/clients/bedrock-client";
import { useMswServer } from "@/test/msw";
import {
  githubCopilotAdapterFactory,
  kimiAdapterFactory,
  kimiCodeAdapterFactory,
} from "./adapters";
import { githubCopilotMessagesAdapterFactory } from "./adapters/github-copilot-messages";
import {
  canReachMember,
  inboundPoolWire,
  memberAdapter,
  memberTransport,
  requestedMaxOutputTokens,
} from "./model-pool-transport";

async function collect(stream: AsyncIterable<unknown>) {
  const items: unknown[] = [];
  for await (const item of stream) items.push(item);
  return items;
}

async function* from(items: unknown[]) {
  yield* items;
}

describe("the output a request allows", () => {
  test("reads the limit from each pool wire", () => {
    expect(requestedMaxOutputTokens({ max_tokens: 4096 })).toBe(4096);
    expect(requestedMaxOutputTokens({ max_output_tokens: 128 })).toBe(128);
    expect(
      requestedMaxOutputTokens({ max_completion_tokens: 900, max_tokens: 10 }),
    ).toBe(900);
    expect(
      requestedMaxOutputTokens({ inferenceConfig: { maxTokens: 512 } }),
    ).toBe(512);
    expect(
      requestedMaxOutputTokens({ generationConfig: { maxOutputTokens: 2048 } }),
    ).toBe(2048);
    expect(
      requestedMaxOutputTokens({
        generation_config: { max_output_tokens: 2048 },
      }),
    ).toBe(2048);
  });

  test("is undefined when the request sets no limit", () => {
    expect(requestedMaxOutputTokens({ messages: [] })).toBeUndefined();
  });
});

describe("which members a client's wire reaches", () => {
  test("reaches the same wire and the pairs a translator connects", () => {
    expect(canReachMember("openai-chat", "zhipuai")).toBe(true);
    expect(canReachMember("openai-chat", "anthropic")).toBe(true);
    expect(canReachMember("openai-chat", "bedrock")).toBe(true);
    expect(canReachMember("anthropic", "zhipuai")).toBe(true);
    expect(canReachMember("anthropic", "bedrock")).toBe(true);
    expect(canReachMember("bedrock-converse", "openai")).toBe(true);
    expect(canReachMember("bedrock-converse", "anthropic")).toBe(true);
    expect(canReachMember("openai-chat", "gemini")).toBe(true);
    expect(canReachMember("anthropic", "gemini")).toBe(true);
    expect(canReachMember("bedrock-converse", "gemini")).toBe(false);
    expect(canReachMember("gemini", "gemini")).toBe(true);
    expect(canReachMember("gemini", "openai")).toBe(true);
    expect(canReachMember("gemini", "anthropic")).toBe(true);
    expect(canReachMember("openai-chat", "kimi")).toBe(true);
    expect(canReachMember("openai-chat", "kimi-code")).toBe(true);
    expect(canReachMember("anthropic", "kimi")).toBe(true);
    expect(canReachMember("anthropic", "kimi-code")).toBe(true);
    expect(canReachMember("openai-responses", "kimi")).toBe(false);
    expect(canReachMember("openai-responses", "kimi-code")).toBe(false);
    expect(memberAdapter("kimi")).toBe(kimiAdapterFactory);
    expect(memberAdapter("kimi-code")).toBe(kimiCodeAdapterFactory);
  });
});

describe("the wire a request arrived in", () => {
  test("serves pools on both Anthropic Messages routes", () => {
    expect(inboundPoolWire("anthropic:messages")).toBe("anthropic");
    expect(inboundPoolWire("github-copilot:messages")).toBe("anthropic");
    expect(inboundPoolWire("github-copilot:responses")).toBe(
      "openai-responses",
    );
    expect(inboundPoolWire("github-copilot:chatCompletions")).toBe(
      "openai-chat",
    );
  });
});

describe("a Claude member on GitHub Copilot", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Copilot's API: the token exchange, then whatever `upstream` answers. */
  function copilot(upstream: (url: string, init?: RequestInit) => Response) {
    const calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("copilot_internal"))
          return Response.json({
            token: "copilot-bearer",
            expires_at: Math.floor(Date.now() / 1000) + 1800,
          });
        calls.push({ url, body: JSON.parse(String(init?.body)) });
        return upstream(url, init);
      }),
    );
    return calls;
  }

  const request = {
    model: "claude-pool",
    max_tokens: 2048,
    thinking: { type: "enabled", budget_tokens: 1024 },
    system: [
      {
        type: "text",
        text: "You are terse.",
        cache_control: { type: "ephemeral" },
      },
    ],
    messages: [
      { role: "user", content: "hello" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Greet back", signature: "sig_1" },
          { type: "text", text: "Hi" },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "again",
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ],
  };
  const reply = {
    id: "msg_copilot",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4.5",
    content: [
      { type: "thinking", thinking: "Greet again", signature: "sig_2" },
      { type: "text", text: "Hi again" },
    ],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: 4,
      output_tokens: 6,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 0,
    },
  };

  test("is reached with the Messages adapter only by an Anthropic client", () => {
    expect(
      memberAdapter("github-copilot", "anthropic", "claude-sonnet-4.5"),
    ).toBe(githubCopilotMessagesAdapterFactory);
    // Copilot serves its other models over chat completions only.
    expect(memberAdapter("github-copilot", "anthropic", "gpt-4.1")).toBe(
      githubCopilotAdapterFactory,
    );
    expect(
      memberAdapter("github-copilot", "openai-chat", "claude-sonnet-4.5"),
    ).toBe(githubCopilotAdapterFactory);
    expect(memberAdapter("github-copilot", "anthropic")).toBe(
      githubCopilotAdapterFactory,
    );
  });

  test("gets a Claude Code request as is, thinking and cache_control included", async () => {
    const calls = copilot(() => Response.json(reply));
    const modelId = "claude-sonnet-4.5";
    const client = memberAdapter(
      "github-copilot",
      "anthropic",
      modelId,
    )?.createClient("gho_member", { source: "api" });
    const transport = memberTransport({
      inbound: "anthropic",
      provider: "github-copilot",
      modelId,
      client,
    });

    await expect(transport.execute(request)).resolves.toEqual(reply);
    expect(calls).toEqual([
      {
        url: "https://api.githubcopilot.com/v1/messages",
        body: { ...request, model: modelId, stream: false },
      },
    ]);
  });

  test("streams Copilot's own events back, thinking and signature included", async () => {
    const events = [
      {
        type: "message_start",
        message: {
          ...reply,
          content: [],
          usage: { input_tokens: 4, output_tokens: 0 },
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "Greet again" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "sig_2" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "Hi again" },
      },
      { type: "content_block_stop", index: 1 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 6 },
      },
      { type: "message_stop" },
    ];
    const calls = copilot(
      () =>
        new Response(
          events
            .map(
              (event) =>
                `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
            )
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const modelId = "claude-sonnet-4.5";
    const client = memberAdapter(
      "github-copilot",
      "anthropic",
      modelId,
    )?.createClient("gho_member", { source: "api" });
    const transport = memberTransport({
      inbound: "anthropic",
      provider: "github-copilot",
      modelId,
      client,
    });
    const onAccepted = vi.fn();

    expect(
      await collect(
        await transport.executeStream({ ...request, stream: true }, onAccepted),
      ),
    ).toEqual(events);
    expect(onAccepted).toHaveBeenCalledOnce();
    expect(calls).toEqual([
      {
        url: "https://api.githubcopilot.com/v1/messages",
        body: { ...request, model: modelId, stream: true },
      },
    ]);
  });

  test("is translated when its client was built with the chat adapter", async () => {
    const execute = vi
      .spyOn(githubCopilotAdapterFactory, "execute")
      .mockResolvedValue({
        id: "chatcmpl_1",
        object: "chat.completion",
        created: 1,
        model: "claude-sonnet-4.5",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Hi" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      } as never);
    const transport = memberTransport({
      inbound: "anthropic",
      provider: "github-copilot",
      modelId: "claude-sonnet-4.5",
      client: "chat-client",
      adapter: githubCopilotAdapterFactory as never,
    });

    await expect(transport.execute(request)).resolves.toMatchObject({
      type: "message",
      content: [{ type: "text", text: "Hi" }],
    });
    expect(execute).toHaveBeenCalledWith(
      "chat-client",
      expect.objectContaining({ model: "claude-sonnet-4.5" }),
    );
  });

  test("still answers through chat completions for another Copilot model", async () => {
    const adapter = memberAdapter("github-copilot", "anthropic", "gpt-4.1")!;
    const execute = vi.spyOn(adapter, "execute").mockResolvedValue({
      id: "chatcmpl_1",
      object: "chat.completion",
      created: 1,
      model: "gpt-4.1",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Hi" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    });
    const transport = memberTransport({
      inbound: "anthropic",
      provider: "github-copilot",
      modelId: "gpt-4.1",
      client: "client",
    });

    await expect(transport.execute(request)).resolves.toMatchObject({
      type: "message",
      content: [{ type: "text", text: "Hi" }],
    });
    // The chat shape has no place for cache_control or thinking blocks.
    const sent = JSON.stringify(execute.mock.calls[0]?.[1]);
    expect(sent).toContain('"model":"gpt-4.1"');
    expect(sent).not.toContain("cache_control");
  });
});

describe("memberTransport", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("sends the same wire as is, with the member's model id", async () => {
    const adapter = memberAdapter("zhipuai")!;
    const execute = vi
      .spyOn(adapter, "execute")
      .mockResolvedValue({ answered: true });

    const transport = memberTransport({
      inbound: "openai-chat",
      provider: "zhipuai",
      modelId: "glm-5-turbo",
      client: "client",
    });
    await expect(
      transport.execute({ model: "glm-5", messages: [] }),
    ).resolves.toEqual({ answered: true });
    expect(execute).toHaveBeenCalledWith("client", {
      model: "glm-5-turbo",
      messages: [],
    });
  });

  test("answers a Claude Code request from an OpenAI-style member", async () => {
    const adapter = memberAdapter("zhipuai")!;
    const executeStream = vi.spyOn(adapter, "executeStream").mockResolvedValue(
      from([
        {
          choices: [
            { index: 0, delta: { content: "Hi" }, finish_reason: null },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      ]) as never,
    );

    const transport = memberTransport({
      inbound: "anthropic",
      provider: "zhipuai",
      modelId: "glm-5",
      client: "client",
    });
    const onAccepted = () => {};
    const events = await collect(
      await transport.executeStream(
        {
          model: "glm-5",
          max_tokens: 100,
          stream: true,
          messages: [{ role: "user", content: "hello" }],
        },
        onAccepted,
      ),
    );

    expect(executeStream).toHaveBeenCalledWith(
      "client",
      expect.objectContaining({
        model: "glm-5",
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      }),
      onAccepted,
    );
    expect(events).toEqual([
      expect.objectContaining({ type: "message_start" }),
      expect.objectContaining({ type: "content_block_start", index: 0 }),
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Hi" },
      },
      { type: "content_block_stop", index: 0 },
      expect.objectContaining({
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
      }),
      { type: "message_stop" },
    ]);
  });

  test("sends a Claude Code request to Claude on Bedrock as is", async () => {
    const reply = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "us.anthropic.claude-haiku-4-5",
      content: [{ type: "text", text: "Hi" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 1 },
    };
    const events = [{ type: "message_start" }, { type: "message_stop" }];
    const client = {
      invoke: vi.fn().mockResolvedValue(reply),
      invokeStream: vi.fn().mockResolvedValue(from(events)),
    };
    const transport = memberTransport({
      inbound: "anthropic",
      provider: "bedrock",
      modelId: "us.anthropic.claude-haiku-4-5",
      client,
    });
    const request = {
      model: "claude-haiku",
      max_tokens: 100,
      stream: true,
      messages: [{ role: "user", content: "hello" }],
    };

    await expect(transport.execute(request)).resolves.toEqual(reply);
    expect(await collect(await transport.executeStream(request))).toEqual(
      events,
    );
    // The model goes in the URL; the body carries Bedrock's protocol version.
    const body = {
      anthropic_version: "bedrock-2023-05-31",
      max_tokens: 100,
      messages: [{ role: "user", content: "hello" }],
    };
    expect(client.invoke).toHaveBeenCalledWith(
      "us.anthropic.claude-haiku-4-5",
      body,
    );
    expect(client.invokeStream).toHaveBeenCalledWith(
      "us.anthropic.claude-haiku-4-5",
      body,
    );
  });

  test("streams another Bedrock model back to a Claude Code request", async () => {
    const adapter = memberAdapter("bedrock")!;
    const executeStream = vi.spyOn(adapter, "executeStream").mockResolvedValue(
      from([
        { messageStart: { role: "assistant" } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Hi" } } },
        { contentBlockStop: { contentBlockIndex: 0 } },
        { messageStop: { stopReason: "end_turn" } },
        {
          metadata: {
            usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
          },
        },
      ]) as never,
    );
    const transport = memberTransport({
      inbound: "anthropic",
      provider: "bedrock",
      modelId: "us.zai.glm-5",
      client: "client",
    });

    const onAccepted = () => {};
    const events = await collect(
      await transport.executeStream(
        {
          model: "glm-5",
          max_tokens: 100,
          stream: true,
          messages: [{ role: "user", content: "hello" }],
        },
        onAccepted,
      ),
    );

    expect(executeStream).toHaveBeenCalledWith(
      "client",
      expect.objectContaining({
        modelId: "us.zai.glm-5",
        messages: [{ role: "user", content: [{ text: "hello" }] }],
      }),
      onAccepted,
    );
    expect(events).toContainEqual({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Hi" },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
      }),
    );
    expect(events.at(-1)).toEqual({ type: "message_stop" });
  });

  test("answers an OpenAI request from an Anthropic member, usage last", async () => {
    const adapter = memberAdapter("anthropic")!;
    vi.spyOn(adapter, "executeStream").mockResolvedValue(
      from([
        {
          type: "message_start",
          message: { usage: { input_tokens: 7, output_tokens: 0 } },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Hi" },
        },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 3 },
        },
        { type: "message_stop" },
      ]) as never,
    );

    const transport = memberTransport({
      inbound: "openai-chat",
      provider: "anthropic",
      modelId: "claude-haiku-4-5",
      client: "client",
    });
    const chunks = (await collect(
      await transport.executeStream({
        model: "haiku",
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      }),
    )) as Array<{
      choices: Array<{ delta: unknown; finish_reason: unknown }>;
      usage?: unknown;
    }>;

    expect(chunks.map((chunk) => chunk.choices[0]?.delta)).toEqual([
      { role: "assistant" },
      { content: "Hi" },
      {},
      undefined,
    ]);
    expect(chunks[2].choices[0].finish_reason).toBe("stop");
    expect(chunks[3].usage).toEqual({
      prompt_tokens: 7,
      completion_tokens: 3,
      total_tokens: 10,
    });
  });

  test("errors on an Anthropic stream that was cut off", async () => {
    const adapter = memberAdapter("anthropic")!;
    vi.spyOn(adapter, "executeStream").mockResolvedValue(
      from([
        { type: "message_start", message: { usage: { input_tokens: 7 } } },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Hal" },
        },
      ]) as never,
    );
    const transport = memberTransport({
      inbound: "openai-chat",
      provider: "anthropic",
      modelId: "claude-haiku-4-5",
      client: "client",
    });
    await expect(
      collect(await transport.executeStream({ model: "haiku", messages: [] })),
    ).rejects.toThrow(/ended before it finished/);
  });
});

const bedrockServer = useMswServer();
for (const inbound of ["openai-chat", "anthropic", "gemini"] as const) {
  for (const stream of [false, true]) {
    test(`normalizes Gemini tool history for a Bedrock fallback (${inbound}, stream=${stream})`, async () => {
      const signedId = `gemsig-${"s".repeat(100)}.call-1`;
      const bodies: {
        messages: { content: Record<string, { toolUseId: string }>[] }[];
      }[] = [];
      bedrockServer.use(
        http.post(
          "https://bedrock.pool.test/model/:model/:operation",
          async ({ request }) => {
            bodies.push((await request.json()) as (typeof bodies)[number]);
            return stream
              ? new HttpResponse(
                  new EventStreamCodec(toUtf8, fromUtf8).encode({
                    headers: {
                      ":message-type": { type: "string", value: "event" },
                      ":event-type": { type: "string", value: "messageStop" },
                      ":content-type": {
                        type: "string",
                        value: "application/json",
                      },
                    },
                    body: fromUtf8(JSON.stringify({ stopReason: "end_turn" })),
                  }),
                  {
                    headers: {
                      "content-type": "application/vnd.amazon.eventstream",
                    },
                  },
                )
              : HttpResponse.json({
                  output: {
                    message: { role: "assistant", content: [{ text: "done" }] },
                  },
                  stopReason: "end_turn",
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                });
          },
        ),
      );
      const transport = memberTransport({
        inbound,
        provider: "bedrock",
        modelId: "amazon.nova-lite-v1:0",
        client: new BedrockClient({
          baseUrl: "https://bedrock.pool.test",
          region: "us-east-1",
          apiKey: "synthetic-bedrock-key",
        }),
      });
      const request =
        inbound === "gemini"
          ? {
              contents: [
                {
                  role: "model",
                  parts: [
                    {
                      functionCall: {
                        id: signedId,
                        name: "read_value",
                        args: {},
                      },
                      thoughtSignature: "synthetic",
                    },
                  ],
                },
                {
                  role: "user",
                  parts: [
                    {
                      functionResponse: {
                        id: signedId,
                        name: "read_value",
                        response: { content: "done" },
                      },
                    },
                  ],
                },
              ],
              generationConfig: { maxOutputTokens: 16 },
            }
          : {
              model: "pool",
              max_tokens: 16,
              messages:
                inbound === "openai-chat"
                  ? [
                      {
                        role: "assistant",
                        content: null,
                        tool_calls: [
                          {
                            id: signedId,
                            type: "function",
                            function: { name: "read_value", arguments: "{}" },
                          },
                        ],
                      },
                      { role: "tool", tool_call_id: signedId, content: "done" },
                    ]
                  : [
                      {
                        role: "assistant",
                        content: [
                          {
                            type: "tool_use",
                            id: signedId,
                            name: "read_value",
                            input: {},
                          },
                        ],
                      },
                      {
                        role: "user",
                        content: [
                          {
                            type: "tool_result",
                            tool_use_id: signedId,
                            content: "done",
                          },
                        ],
                      },
                    ],
            };
      if (stream) await collect(await transport.executeStream(request));
      else await transport.execute(request);
      expect(bodies).toHaveLength(1);
      const use = bodies[0].messages[0].content[0].toolUse.toolUseId;
      const result = bodies[0].messages[1].content[0].toolResult.toolUseId;
      expect(use).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(result).toBe(use);
      expect(use).not.toBe(signedId);
    });
  }
}

for (const [stopReason, expected] of [
  ["refusal", "SAFETY"],
  ["model_context_window_exceeded", "MAX_TOKENS"],
] as const) {
  for (const stream of [false, true]) {
    test(`preserves Anthropic ${stopReason} for a native Gemini fallback (stream=${stream})`, async () => {
      const base = {
        id: "stop-reason",
        type: "message",
        role: "assistant",
        model: "claude-haiku-4-5",
        content: [],
        usage: { input_tokens: 2, output_tokens: 0 },
        stop_reason: stopReason,
        stop_sequence: null,
      };
      bedrockServer.use(
        http.post("https://anthropic.pool.test/v1/messages", () =>
          stream
            ? new HttpResponse(
                [
                  {
                    type: "message_start",
                    message: { ...base, stop_reason: null },
                  },
                  {
                    type: "message_delta",
                    delta: { stop_reason: stopReason, stop_sequence: null },
                    usage: { output_tokens: 0 },
                  },
                  { type: "message_stop" },
                ]
                  .map(
                    (event) =>
                      `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
                  )
                  .join(""),
                { headers: { "content-type": "text/event-stream" } },
              )
            : HttpResponse.json(base),
        ),
      );
      const transport = memberTransport({
        inbound: "gemini",
        provider: "anthropic",
        modelId: "claude-haiku-4-5",
        client: new AnthropicSDK({
          apiKey: "synthetic-key",
          baseURL: "https://anthropic.pool.test",
          maxRetries: 0,
        }),
      });
      const request = {
        contents: [{ role: "user", parts: [{ text: "synthetic request" }] }],
        generationConfig: { maxOutputTokens: 32 },
      };
      const responses = (
        stream
          ? await collect(await transport.executeStream(request))
          : [await transport.execute(request)]
      ) as { candidates?: { finishReason?: string }[] }[];
      expect(
        responses
          .flatMap((response) => response.candidates ?? [])
          .map((candidate) => candidate.finishReason)
          .filter(Boolean),
      ).toEqual([expected]);
    });
  }
}

for (const stream of [false, true]) {
  test(`uses the selected Nova pool member for reasoning (stream=${stream})`, async () => {
    const bodies: Record<string, unknown>[] = [];
    bedrockServer.use(
      http.post(
        "https://bedrock.pool.test/model/:model/:operation",
        async ({ request, params }) => {
          expect(params.model).toBe("us.amazon.nova-2-lite-v1:0");
          bodies.push((await request.json()) as Record<string, unknown>);
          if (!stream)
            return HttpResponse.json({
              output: {
                message: {
                  role: "assistant",
                  content: [
                    {
                      reasoningContent: {
                        reasoningText: { text: "[REDACTED]" },
                      },
                    },
                    { text: "42" },
                  ],
                },
              },
              stopReason: "end_turn",
              usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
            });
          const events = [
            ["messageStart", { role: "assistant" }],
            [
              "contentBlockDelta",
              {
                contentBlockIndex: 0,
                delta: { reasoningContent: { text: "[REDACTED]" } },
              },
            ],
            ["contentBlockStop", { contentBlockIndex: 0 }],
            [
              "contentBlockDelta",
              { contentBlockIndex: 1, delta: { text: "42" } },
            ],
            ["contentBlockStop", { contentBlockIndex: 1 }],
            ["messageStop", { stopReason: "end_turn" }],
          ] as const;
          return new HttpResponse(
            Buffer.concat(
              events.map(([type, body]) =>
                new EventStreamCodec(toUtf8, fromUtf8).encode({
                  headers: {
                    ":message-type": { type: "string", value: "event" },
                    ":event-type": { type: "string", value: type },
                    ":content-type": {
                      type: "string",
                      value: "application/json",
                    },
                  },
                  body: fromUtf8(JSON.stringify(body)),
                }),
              ),
            ),
            {
              headers: { "content-type": "application/vnd.amazon.eventstream" },
            },
          );
        },
      ),
    );
    const transport = memberTransport({
      inbound: "openai-chat",
      provider: "bedrock",
      modelId: "us.amazon.nova-2-lite-v1:0",
      client: new BedrockClient({
        baseUrl: "https://bedrock.pool.test",
        region: "us-east-2",
        apiKey: "synthetic-key",
      }),
    });
    const request = {
      model: "reasoning-pool",
      messages: [{ role: "user", content: "17 + 25" }],
      reasoning_effort: "medium",
      max_completion_tokens: 400,
    };
    const results = stream
      ? await collect(await transport.executeStream(request))
      : [await transport.execute(request)];
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({
      inferenceConfig: { maxTokens: 400 },
      additionalModelRequestFields: {
        reasoningConfig: { type: "enabled", maxReasoningEffort: "medium" },
      },
    });
    expect(JSON.stringify(results)).toContain(
      '"reasoning_content":"[REDACTED]"',
    );
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ model: "reasoning-pool" }),
      ]),
    );
    expect(request.model).toBe("reasoning-pool");
  });

  test(`records that a native Converse pool member answered without the refused outputConfig (stream=${stream})`, async () => {
    const bodies: Record<string, unknown>[] = [];
    bedrockServer.use(
      http.post(
        "https://bedrock.pool.test/model/:model/:operation",
        async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          bodies.push(body);
          if (body.outputConfig)
            return HttpResponse.json(
              {
                message:
                  "This model doesn't support the outputConfig field. Remove outputConfig and try again.",
              },
              { status: 400 },
            );
          if (!stream)
            return HttpResponse.json({
              output: {
                message: { role: "assistant", content: [{ text: "answer" }] },
              },
              stopReason: "end_turn",
              usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
            });
          const events = [
            ["messageStart", { role: "assistant" }],
            [
              "contentBlockDelta",
              { contentBlockIndex: 0, delta: { text: "answer" } },
            ],
            ["contentBlockStop", { contentBlockIndex: 0 }],
            ["messageStop", { stopReason: "end_turn" }],
          ] as const;
          return new HttpResponse(
            Buffer.concat(
              events.map(([type, eventBody]) =>
                new EventStreamCodec(toUtf8, fromUtf8).encode({
                  headers: {
                    ":message-type": { type: "string", value: "event" },
                    ":event-type": { type: "string", value: type },
                    ":content-type": {
                      type: "string",
                      value: "application/json",
                    },
                  },
                  body: fromUtf8(JSON.stringify(eventBody)),
                }),
              ),
            ),
            {
              headers: { "content-type": "application/vnd.amazon.eventstream" },
            },
          );
        },
      ),
    );
    const transport = memberTransport({
      inbound: "bedrock-converse",
      provider: "bedrock",
      modelId: "us.amazon.nova-lite-v1:0",
      client: new BedrockClient({
        baseUrl: "https://bedrock.pool.test",
        region: "us-east-2",
        apiKey: "synthetic-key",
      }),
    });
    // The handler stores this object as the request sent to the model.
    const request: Record<string, unknown> = {
      modelId: "structured-pool",
      messages: [{ role: "user", content: [{ text: "Reply OK." }] }],
      outputConfig: {
        textFormat: {
          type: "json_schema",
          structure: {
            jsonSchema: { schema: '{"type":"object"}', name: "status_result" },
          },
        },
      },
      _isStreaming: stream,
    };

    const results = stream
      ? await collect(await transport.executeStream(request))
      : [await transport.execute(request)];

    expect(JSON.stringify(results)).toContain("answer");
    expect(bodies.map((body) => Boolean(body.outputConfig))).toEqual([
      true,
      false,
    ]);
    expect(request).not.toHaveProperty("outputConfig");
    expect(request.modelId).toBe("structured-pool");
  });

  test(`rejects an unsupported selected member instead of trusting a Nova pool alias (stream=${stream})`, async () => {
    const transport = memberTransport({
      inbound: "openai-chat",
      provider: "bedrock",
      modelId: "amazon.nova-lite-v1:0",
      client: new BedrockClient({
        baseUrl: "https://bedrock.pool.test",
        region: "us-east-2",
        apiKey: "synthetic-key",
      }),
    });
    const request = {
      model: "us.amazon.nova-2-lite-v1:0",
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: "medium",
    };
    await expect(
      stream ? transport.executeStream(request) : transport.execute(request),
    ).rejects.toThrow("reasoning_effort is not supported");
  });
}
