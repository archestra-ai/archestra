import { vi } from "vitest";
import { createFastifyInstance } from "@/fastify-instance";
import { InteractionModel, ModelModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { makePassthroughCredential } from "@/test/llm-proxy-credentials";
import { bedrockAdapterFactory } from "../adapters/bedrock";
import bedrockOpenaiProxyRoutes from "./bedrock-openai";

beforeEach(async () => {
  await ModelModel.create({
    externalId: "bedrock/zai.glm-4.7",
    provider: "bedrock",
    modelId: "zai.glm-4.7",
    inputModalities: ["text"],
    outputModalities: ["text"],
  });
});

async function* asyncIterable<T>(items: T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}

function createFastifyApp() {
  return createFastifyInstance();
}

function parseSseChunks(body: string): unknown[] {
  const out: unknown[] = [];
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (payload === "[DONE]") out.push("[DONE]");
    else if (payload) out.push(JSON.parse(payload));
  }
  return out;
}

const HEADERS = {
  "content-type": "application/json",
  authorization: "Bearer test-key",
  "user-agent": "test-client",
};

describe("/v1/bedrock/openai/chat/completions — non-streaming", () => {
  afterEach(() => vi.restoreAllMocks());

  test("translates OpenAI body → Converse, returns OpenAI chat.completion", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const captured: Record<string, unknown>[] = [];
    vi.spyOn(bedrockAdapterFactory, "createClient").mockImplementation(
      () =>
        ({
          converse: async (modelId: string, req: Record<string, unknown>) => {
            captured.push({ modelId, ...req });
            return {
              $metadata: { requestId: "req_1" },
              output: {
                message: {
                  role: "assistant",
                  content: [{ text: "Hello from Bedrock" }],
                },
              },
              stopReason: "end_turn",
              usage: { inputTokens: 12, outputTokens: 3 },
            };
          },
          converseStream: async () => asyncIterable([]),
        }) as never,
    );

    const app = createFastifyApp();
    await app.register(bedrockOpenaiProxyRoutes);
    const agent = await makeAgent({ name: "bedrock-openai-agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/bedrock/openai/${agent.id}/chat/completions`,
      headers: { ...HEADERS, "x-archestra-virtual-key": passthroughKey },
      payload: {
        model: "zai.glm-4.7",
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: "hi" },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();

    // OpenAI-shape response
    expect(body.object).toBe("chat.completion");
    expect(body.model).toBe("zai.glm-4.7");
    expect(body.choices).toHaveLength(1);
    expect(body.choices[0].finish_reason).toBe("stop");
    expect(body.choices[0].message.role).toBe("assistant");
    expect(body.choices[0].message.content).toBe("Hello from Bedrock");
    expect(body.usage).toEqual({
      prompt_tokens: 12,
      completion_tokens: 3,
      total_tokens: 15,
    });

    // Bedrock client was called with a Converse-shape body (translation happened)
    expect(captured).toHaveLength(1);
    expect(captured[0].modelId).toBe("zai.glm-4.7");
    expect(captured[0].system).toEqual([{ text: "be brief" }]);
    expect(captured[0].messages).toEqual([
      { role: "user", content: [{ text: "hi" }] },
    ]);
  });
  test("carries Nova reasoning across the real request and response routes", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const novaModelId = "us.amazon.nova-2-lite-v1:0";
    await ModelModel.create({
      externalId: `bedrock/${novaModelId}`,
      provider: "bedrock",
      modelId: novaModelId,
      inputModalities: ["text"],
      outputModalities: ["text"],
    });

    const captured: Record<string, unknown>[] = [];
    vi.spyOn(bedrockAdapterFactory, "createClient").mockImplementation(
      () =>
        ({
          converse: async (modelId: string, req: Record<string, unknown>) => {
            captured.push({ modelId, ...req });
            return {
              $metadata: { requestId: "req_1" },
              output: {
                message: {
                  role: "assistant",
                  content: [
                    {
                      reasoningContent: {
                        reasoningText: { text: "[REDACTED]" },
                      },
                    },
                    { text: "Hello from Bedrock" },
                  ],
                },
              },
              stopReason: "end_turn",
              usage: { inputTokens: 12, outputTokens: 3 },
            };
          },
          converseStream: async () => asyncIterable([]),
        }) as never,
    );

    const app = createFastifyApp();
    await app.register(bedrockOpenaiProxyRoutes);
    const agent = await makeAgent({ name: "bedrock-openai-agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/bedrock/openai/${agent.id}/chat/completions`,
      headers: { ...HEADERS, "x-archestra-virtual-key": passthroughKey },
      payload: {
        model: novaModelId,
        reasoning_effort: "medium",
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: "hi" },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();

    // OpenAI-shape response
    expect(body.object).toBe("chat.completion");
    expect(body.model).toBe(novaModelId);
    expect(body.choices).toHaveLength(1);
    expect(body.choices[0].finish_reason).toBe("stop");
    expect(body.choices[0].message.role).toBe("assistant");
    expect(body.choices[0].message.content).toBe("Hello from Bedrock");
    expect(body.choices[0].message.reasoning_content).toBe("[REDACTED]");
    expect(body.usage).toEqual({
      prompt_tokens: 12,
      completion_tokens: 3,
      total_tokens: 15,
    });

    // Bedrock client was called with a Converse-shape body (translation happened)
    expect(captured).toHaveLength(1);
    expect(captured[0].modelId).toBe(novaModelId);
    expect(captured[0].additionalModelRequestFields).toEqual({
      reasoningConfig: { type: "enabled", maxReasoningEffort: "medium" },
    });
    expect(captured[0].system).toEqual([{ text: "be brief" }]);
    expect(captured[0].messages).toEqual([
      { role: "user", content: [{ text: "hi" }] },
    ]);
  });

  test("assistant tool_calls + tool results translate correctly", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const captured: Record<string, unknown>[] = [];
    vi.spyOn(bedrockAdapterFactory, "createClient").mockImplementation(
      () =>
        ({
          converse: async (modelId: string, req: Record<string, unknown>) => {
            captured.push({ modelId, ...req });
            return {
              $metadata: { requestId: "req_2" },
              output: {
                message: {
                  role: "assistant",
                  content: [
                    {
                      toolUse: {
                        toolUseId: "t_new",
                        name: "get_weather",
                        input: { city: "NYC" },
                      },
                    },
                  ],
                },
              },
              stopReason: "tool_use",
              usage: { inputTokens: 20, outputTokens: 10 },
            };
          },
          converseStream: async () => asyncIterable([]),
        }) as never,
    );

    const app = createFastifyApp();
    await app.register(bedrockOpenaiProxyRoutes);
    const agent = await makeAgent({ name: "bedrock-openai-tools" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/bedrock/openai/${agent.id}/chat/completions`,
      headers: { ...HEADERS, "x-archestra-virtual-key": passthroughKey },
      payload: {
        model: "zai.glm-4.7",
        messages: [
          { role: "user", content: "weather?" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "t_old",
                type: "function",
                function: {
                  name: "get_weather",
                  arguments: '{"city":"SF"}',
                },
              },
            ],
          },
          { role: "tool", tool_call_id: "t_old", content: "sunny" },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "get_weather",
              description: "gets weather",
              parameters: {
                type: "object",
                properties: { city: { type: "string" } },
              },
            },
          },
        ],
        tool_choice: "auto",
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();

    // OpenAI-shape tool_calls in response
    expect(body.choices[0].finish_reason).toBe("tool_calls");
    expect(body.choices[0].message.tool_calls).toEqual([
      {
        id: "t_new",
        type: "function",
        function: {
          name: "get_weather",
          arguments: '{"city":"NYC"}',
        },
      },
    ]);

    // Converse body sent to Bedrock has correct toolConfig + messages
    const sent = captured[0] as Record<string, unknown> & {
      messages: Array<Record<string, unknown>>;
      toolConfig: Record<string, unknown>;
    };
    expect(sent.toolConfig).toMatchObject({
      tools: [
        {
          toolSpec: {
            name: "get_weather",
            description: "gets weather",
            inputSchema: { json: { type: "object" } },
          },
        },
      ],
      toolChoice: { auto: {} },
    });
    // The tool-result message (OpenAI role:"tool") became a user message with a toolResult block
    expect(sent.messages[2]).toEqual({
      role: "user",
      content: [
        {
          toolResult: {
            toolUseId: "t_old",
            content: [{ text: "sunny" }],
          },
        },
      ],
    });
    // The assistant tool_call arguments (JSON string) got parsed into an object
    expect(sent.messages[1]).toEqual({
      role: "assistant",
      content: [
        {
          toolUse: {
            toolUseId: "t_old",
            name: "get_weather",
            input: { city: "SF" },
          },
        },
      ],
    });
  });

  test("sanitizes client tool names Bedrock would reject, and restores them in the response", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const clientToolName = "weather.get current@v2";
    const providerToolName = "weather_get_current_v2";
    const captured: Record<string, unknown>[] = [];
    vi.spyOn(bedrockAdapterFactory, "createClient").mockImplementation(
      () =>
        ({
          converse: async (modelId: string, req: Record<string, unknown>) => {
            captured.push({ modelId, ...req });
            // Bedrock only ever echoes the provider-facing name back.
            return {
              $metadata: { requestId: "req_3" },
              output: {
                message: {
                  role: "assistant",
                  content: [
                    {
                      toolUse: {
                        toolUseId: "t_new",
                        name: providerToolName,
                        input: { city: "Berlin" },
                      },
                    },
                  ],
                },
              },
              stopReason: "tool_use",
              usage: { inputTokens: 20, outputTokens: 10 },
            };
          },
          converseStream: async () => asyncIterable([]),
        }) as never,
    );

    const app = createFastifyApp();
    await app.register(bedrockOpenaiProxyRoutes);
    const agent = await makeAgent({ name: "bedrock-openai-tool-name" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/bedrock/openai/${agent.id}/chat/completions`,
      headers: { ...HEADERS, "x-archestra-virtual-key": passthroughKey },
      payload: {
        model: "zai.glm-4.7",
        messages: [{ role: "user", content: "weather?" }],
        tools: [
          {
            type: "function",
            function: {
              name: clientToolName,
              description: "gets weather",
              parameters: {
                type: "object",
                properties: { city: { type: "string" } },
              },
            },
          },
        ],
        tool_choice: {
          type: "function",
          function: { name: clientToolName },
        },
      },
    });

    expect(response.statusCode).toBe(200);

    // Bedrock rejects ^[a-zA-Z0-9_-]{1,64}$ violations, so the name that
    // reaches it must be sanitized everywhere it appears.
    const sent = captured[0] as Record<string, unknown> & {
      toolConfig: {
        tools: Array<{ toolSpec: { name: string } }>;
        toolChoice: unknown;
      };
    };
    expect(sent.toolConfig.tools[0].toolSpec.name).toBe(providerToolName);
    expect(sent.toolConfig.toolChoice).toEqual({
      tool: { name: providerToolName },
    });

    // The client still sees the name it sent.
    const body = response.json();
    expect(body.choices[0].message.tool_calls).toEqual([
      {
        id: "t_new",
        type: "function",
        function: {
          name: clientToolName,
          arguments: '{"city":"Berlin"}',
        },
      },
    ]);
  });
});

describe("/v1/bedrock/openai/chat/completions — streaming", () => {
  afterEach(() => vi.restoreAllMocks());

  test("emits OpenAI SSE chunks and [DONE] terminator", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    vi.spyOn(bedrockAdapterFactory, "createClient").mockImplementation(
      () =>
        ({
          converse: async () => ({}) as never,
          converseStream: async () =>
            asyncIterable([
              { messageStart: { role: "assistant" } },
              {
                contentBlockDelta: {
                  contentBlockIndex: 0,
                  delta: { text: "Hello" },
                },
              },
              {
                contentBlockDelta: {
                  contentBlockIndex: 0,
                  delta: { text: " world" },
                },
              },
              { messageStop: { stopReason: "end_turn" } },
              {
                metadata: {
                  usage: {
                    inputTokens: 5,
                    outputTokens: 2,
                    totalTokens: 7,
                  },
                },
              },
            ]),
        }) as never,
    );

    const app = createFastifyApp();
    await app.register(bedrockOpenaiProxyRoutes);
    const agent = await makeAgent({ name: "bedrock-openai-stream" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/bedrock/openai/${agent.id}/chat/completions`,
      headers: { ...HEADERS, "x-archestra-virtual-key": passthroughKey },
      payload: {
        model: "zai.glm-4.7",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      },
    });

    expect(response.statusCode).toBe(200);
    const events = parseSseChunks(response.body);

    // First chunk: role delta
    // oxlint-disable-next-line typescript/no-explicit-any -- inspection
    expect((events[0] as any).choices[0].delta).toEqual({ role: "assistant" });

    // content deltas (two of them)
    const contents = events
      // oxlint-disable-next-line typescript/no-explicit-any -- inspection
      .filter((e: any) => e?.choices?.[0]?.delta?.content)
      // oxlint-disable-next-line typescript/no-explicit-any -- inspection
      .map((e: any) => e.choices[0].delta.content);
    expect(contents).toEqual(["Hello", " world"]);

    // last real chunk carries finish_reason
    const finishIdx = events.findIndex(
      // oxlint-disable-next-line typescript/no-explicit-any -- inspection
      (e: any) => e?.choices?.[0]?.finish_reason != null,
    );
    expect(finishIdx).toBeGreaterThanOrEqual(0);
    // oxlint-disable-next-line typescript/no-explicit-any -- inspection
    expect((events[finishIdx] as any).choices[0].finish_reason).toBe("stop");

    // Terminator
    expect(events[events.length - 1]).toBe("[DONE]");
  });

  test("streaming tool call is re-emitted as OpenAI tool_calls deltas", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    vi.spyOn(bedrockAdapterFactory, "createClient").mockImplementation(
      () =>
        ({
          converse: async () => ({}) as never,
          converseStream: async () =>
            asyncIterable([
              { messageStart: { role: "assistant" } },
              {
                contentBlockStart: {
                  contentBlockIndex: 0,
                  start: {
                    toolUse: { toolUseId: "t_1", name: "do_thing" },
                  },
                },
              },
              {
                contentBlockDelta: {
                  contentBlockIndex: 0,
                  delta: { toolUse: { input: '{"a":1}' } },
                },
              },
              { contentBlockStop: { contentBlockIndex: 0 } },
              { messageStop: { stopReason: "tool_use" } },
              {
                metadata: {
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                },
              },
            ]),
        }) as never,
    );

    const app = createFastifyApp();
    await app.register(bedrockOpenaiProxyRoutes);
    const agent = await makeAgent({ name: "bedrock-openai-stream-tool" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/bedrock/openai/${agent.id}/chat/completions`,
      headers: { ...HEADERS, "x-archestra-virtual-key": passthroughKey },
      payload: {
        model: "zai.glm-4.7",
        messages: [{ role: "user", content: "do the thing" }],
        tools: [
          {
            type: "function",
            function: {
              name: "do_thing",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
        stream: true,
      },
    });

    expect(response.statusCode).toBe(200);
    const events = parseSseChunks(response.body);

    // tool-call opening: has id, name, empty args
    const open = events.find(
      // oxlint-disable-next-line typescript/no-explicit-any -- inspection
      (e: any) =>
        e?.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === "do_thing",
    );
    expect(open).toBeDefined();
    // oxlint-disable-next-line typescript/no-explicit-any -- inspection
    expect((open as any).choices[0].delta.tool_calls[0]).toMatchObject({
      index: 0,
      id: "t_1",
      type: "function",
      function: { name: "do_thing", arguments: "" },
    });

    // arg delta carries partial JSON
    const argsDelta = events.find(
      // oxlint-disable-next-line typescript/no-explicit-any -- inspection
      (e: any) =>
        e?.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments?.length >
        0,
    );
    // oxlint-disable-next-line typescript/no-explicit-any -- inspection
    expect((argsDelta as any).choices[0].delta.tool_calls[0]).toMatchObject({
      index: 0,
      function: { arguments: '{"a":1}' },
    });

    // finish_reason tool_calls
    const finish = events.find(
      // oxlint-disable-next-line typescript/no-explicit-any -- inspection
      (e: any) => e?.choices?.[0]?.finish_reason != null,
    );
    // oxlint-disable-next-line typescript/no-explicit-any -- inspection
    expect((finish as any).choices[0].finish_reason).toBe("tool_calls");

    expect(events[events.length - 1]).toBe("[DONE]");
  });
});

describe("/v1/bedrock/openai/chat/completions — streamed usage", () => {
  afterEach(() => vi.restoreAllMocks());

  const usage = {
    inputTokens: 12,
    outputTokens: 3,
    totalTokens: 9015,
    cacheReadInputTokens: 8000,
    cacheWriteInputTokens: 1000,
  };

  function mockToolCallStream() {
    vi.spyOn(bedrockAdapterFactory, "createClient").mockImplementation(
      () =>
        ({
          converse: async () => ({}) as never,
          converseStream: async () =>
            asyncIterable([
              { messageStart: { role: "assistant" } },
              {
                contentBlockDelta: {
                  contentBlockIndex: 0,
                  delta: { text: "Calling it." },
                },
              },
              { contentBlockStop: { contentBlockIndex: 0 } },
              {
                contentBlockStart: {
                  contentBlockIndex: 1,
                  start: { toolUse: { toolUseId: "t_1", name: "do_thing" } },
                },
              },
              {
                contentBlockDelta: {
                  contentBlockIndex: 1,
                  delta: { toolUse: { input: '{"a":1}' } },
                },
              },
              { contentBlockStop: { contentBlockIndex: 1 } },
              { messageStop: { stopReason: "tool_use" } },
              { metadata: { usage, metrics: { latencyMs: 10 } } },
            ]),
        }) as never,
    );
  }

  async function streamTurn(
    fixtures: {
      // oxlint-disable-next-line typescript/no-explicit-any -- test fixtures
      makeAgent: any;
      // oxlint-disable-next-line typescript/no-explicit-any -- test fixtures
      makeMember: any;
      // oxlint-disable-next-line typescript/no-explicit-any -- test fixtures
      makeUser: any;
    },
    streamOptions?: { include_usage: boolean },
  ) {
    mockToolCallStream();
    const app = createFastifyApp();
    await app.register(bedrockOpenaiProxyRoutes);
    const agent = await fixtures.makeAgent({ name: "bedrock-openai-usage" });
    const owner = await fixtures.makeUser();
    await fixtures.makeMember(owner.id, agent.organizationId);
    const passthroughKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });
    const response = await app.inject({
      method: "POST",
      url: `/v1/bedrock/openai/${agent.id}/chat/completions`,
      headers: { ...HEADERS, "x-archestra-virtual-key": passthroughKey },
      payload: {
        model: "zai.glm-4.7",
        messages: [{ role: "user", content: "do the thing" }],
        tools: [
          {
            type: "function",
            function: {
              name: "do_thing",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
        stream: true,
        ...(streamOptions ? { stream_options: streamOptions } : {}),
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    return parseSseChunks(response.body) as Array<
      Record<string, unknown> | "[DONE]"
    >;
  }

  async function expectRecordedUsage() {
    const logged = await InteractionModel.findAllPaginated({
      limit: 1,
      offset: 0,
    });
    expect(logged.data[0]).toMatchObject({
      type: "bedrock:converse",
      inputTokens: 12,
      outputTokens: 3,
      cacheReadTokens: 8000,
      cacheWriteTokens: 1000,
    });
  }

  test("include_usage sends usage as the last chunk, after the tool calls and finish reason", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const events = await streamTurn(
      { makeAgent, makeMember, makeUser },
      { include_usage: true },
    );

    expect(events.at(-1)).toBe("[DONE]");
    expect(events.at(-2)).toMatchObject({
      object: "chat.completion.chunk",
      model: "zai.glm-4.7",
      choices: [],
      usage: {
        prompt_tokens: 9012,
        completion_tokens: 3,
        total_tokens: 9015,
        prompt_tokens_details: {
          cached_tokens: 8000,
          cache_write_tokens: 1000,
        },
      },
    });
    expect(events.at(-3)).toMatchObject({
      choices: [{ delta: {}, finish_reason: "tool_calls" }],
    });
    // Only the final chunk carries usage, and the tool call reaches the client.
    expect(
      events.filter((e) => typeof e === "object" && "usage" in e),
    ).toHaveLength(1);
    expect(
      events.some(
        (e) =>
          typeof e === "object" &&
          // oxlint-disable-next-line typescript/no-explicit-any -- inspection
          (e as any).choices?.[0]?.delta?.tool_calls?.[0]?.id === "t_1",
      ),
    ).toBe(true);

    await expectRecordedUsage();
  });

  test("without include_usage the client gets no usage, and the turn's usage is still recorded", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const events = await streamTurn({ makeAgent, makeMember, makeUser });

    expect(events.at(-1)).toBe("[DONE]");
    expect(events.at(-2)).toMatchObject({
      choices: [{ finish_reason: "tool_calls" }],
    });
    expect(
      events.filter((e) => typeof e === "object" && "usage" in e),
    ).toHaveLength(0);

    await expectRecordedUsage();
  });
});

describe("/v1/bedrock/openai/chat/completions — auth gate", () => {
  afterEach(() => vi.restoreAllMocks());

  test("returns 401 when no bearer is provided and IAM is disabled", async ({
    makeAgent,
  }) => {
    const createClientSpy = vi
      .spyOn(bedrockAdapterFactory, "createClient")
      .mockImplementation(() => ({}) as never);

    const app = createFastifyApp();
    await app.register(bedrockOpenaiProxyRoutes);
    const agent = await makeAgent({ name: "bedrock-openai-auth" });

    const response = await app.inject({
      method: "POST",
      url: `/v1/bedrock/openai/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        "user-agent": "test-client",
      },
      payload: {
        model: "zai.glm-4.7",
        messages: [{ role: "user", content: "hi" }],
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.body).toMatch(/Authentication required/i);
    // Crucially, we never reached the Bedrock adapter — no SigV4-time failure.
    expect(createClientSpy).not.toHaveBeenCalled();
  });
});

describe("/v1/bedrock/openai/chat/completions — default reasoning effort", () => {
  afterEach(() => vi.restoreAllMocks());

  const GPT_OSS = "openai.gpt-oss-120b-1:0";

  async function sendChat(params: {
    fixtures: {
      makeAgent: (o: { name: string }) => Promise<{
        id: string;
        organizationId: string;
      }>;
      makeMember: (userId: string, organizationId: string) => Promise<unknown>;
      makeUser: () => Promise<{ id: string }>;
    };
    defaultEffort: "low" | "high";
    body: Record<string, unknown>;
  }) {
    const model = await ModelModel.create({
      externalId: `bedrock/${GPT_OSS}`,
      provider: "bedrock",
      modelId: GPT_OSS,
      inputModalities: ["text"],
      outputModalities: ["text"],
    });
    await ModelModel.update(model.id, {
      configuredParameters: { reasoning_effort: params.defaultEffort },
    });

    const captured: Record<string, unknown>[] = [];
    vi.spyOn(bedrockAdapterFactory, "createClient").mockImplementation(
      () =>
        ({
          converse: async (_modelId: string, req: Record<string, unknown>) => {
            captured.push(req);
            return {
              output: {
                message: { role: "assistant", content: [{ text: "ok" }] },
              },
              stopReason: "end_turn",
              usage: { inputTokens: 3, outputTokens: 1 },
            };
          },
        }) as never,
    );

    const app = createFastifyApp();
    await app.register(bedrockOpenaiProxyRoutes);
    const { makeAgent, makeMember, makeUser } = params.fixtures;
    const agent = await makeAgent({ name: "bedrock-default-effort-agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/bedrock/openai/${agent.id}/chat/completions`,
      headers: { ...HEADERS, "x-archestra-virtual-key": passthroughKey },
      payload: {
        model: GPT_OSS,
        messages: [{ role: "user", content: "hi" }],
        ...params.body,
      },
    });
    await app.close();
    return { response, captured };
  }

  test("sends the model's default when the client sets none", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const { response, captured } = await sendChat({
      fixtures: { makeAgent, makeMember, makeUser },
      defaultEffort: "high",
      body: {},
    });

    expect(response.statusCode).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].additionalModelRequestFields).toEqual({
      reasoning_effort: "high",
    });
  });

  test("keeps the client's reasoning_effort", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const { response, captured } = await sendChat({
      fixtures: { makeAgent, makeMember, makeUser },
      defaultEffort: "high",
      body: { reasoning_effort: "low" },
    });

    expect(response.statusCode).toBe(200);
    expect(captured[0].additionalModelRequestFields).toEqual({
      reasoning_effort: "low",
    });
  });
});
