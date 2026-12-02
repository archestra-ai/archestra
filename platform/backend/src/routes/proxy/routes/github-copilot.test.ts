/**
 * GitHub Copilot proxy route tests.
 *
 * Regression coverage for T-959: Copilot's /chat/completions can reject a
 * model that its own /models catalog advertises (and that we therefore
 * synced and offered in the picker) with a 400
 * `{"error":{"message":"The requested model is not supported.","type":"api_validation_error"}}`.
 *
 * These tests drive the real route, adapter, and Copilot fetch wrapper
 * (token exchange + editor-identity headers) with the network faked at the
 * wire, pinning:
 *   - the exact request Copilot receives (catalogued model name — never a
 *     models.id UUID — plus the exchanged bearer and integration headers)
 *   - how the upstream rejection surfaces to the proxy caller
 */
import { createOpenAI } from "@ai-sdk/openai";
import { generateText } from "ai";
import { HttpResponse, http } from "msw";
import { createFastifyInstance } from "@/fastify-instance";
import {
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  VirtualApiKeyModel,
} from "@/models";
import { accessGrants, beforeEach, describe, expect, test } from "@/test";
import { makePassthroughCredential } from "@/test/llm-proxy-credentials";
import { useMswServer } from "@/test/msw";
import { GithubCopilot } from "@/types";
import githubCopilotProxyRoutes from "./github-copilot";
import modelRouterProxyRoutes from "./model-router";

beforeEach(async () => {
  await ModelModel.create({
    externalId: "github-copilot/gpt-4",
    provider: "github-copilot",
    modelId: "gpt-4",
    inputModalities: ["text"],
    outputModalities: ["text"],
  });
});

const COPILOT_TOKEN_EXCHANGE_URL =
  "https://api.github.com/copilot_internal/v2/token";
const COPILOT_CHAT_COMPLETIONS_URL =
  "https://api.githubcopilot.com/chat/completions";

/** The exact upstream rejection observed in T-959. */
const MODEL_NOT_SUPPORTED_BODY = {
  error: {
    message: GithubCopilot.API.MODEL_NOT_SUPPORTED_MESSAGE,
    type: "api_validation_error",
  },
};

// The Copilot bearer cache is keyed by the GitHub token, so each test uses a
// fresh token to stay independent of the singleton token manager's state.
let tokenCounter = 0;
function uniqueGithubToken(): string {
  tokenCounter += 1;
  return `gho_proxy_test_${Date.now()}_${tokenCounter}`;
}

function createTestApp() {
  return createFastifyInstance();
}

// biome-ignore lint/correctness/useHookAtTopLevel: vitest lifecycle helper (per-test MSW server), not a React hook
const server = useMswServer();

function stubTokenExchange() {
  server.use(
    http.get(COPILOT_TOKEN_EXCHANGE_URL, () =>
      HttpResponse.json({
        token: "copilot-bearer-test",
        expires_at: Math.floor(Date.now() / 1000) + 1800,
      }),
    ),
  );
}

describe("GitHub Copilot proxy — upstream model rejection (T-959)", () => {
  test("non-streaming: sends the catalogued model name with the exchanged bearer, surfaces Copilot's 400", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createTestApp();
    await app.register(githubCopilotProxyRoutes);
    const agent = await makeAgent({ name: "Copilot Proxy Agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });

    stubTokenExchange();
    let upstreamModel: unknown;
    let upstreamAuthorization: string | null = null;
    let upstreamIntegrationId: string | null = null;
    server.use(
      http.post(COPILOT_CHAT_COMPLETIONS_URL, async ({ request }) => {
        const body = (await request.json()) as { model?: unknown };
        upstreamModel = body.model;
        upstreamAuthorization = request.headers.get("authorization");
        upstreamIntegrationId = request.headers.get("copilot-integration-id");
        return HttpResponse.json(MODEL_NOT_SUPPORTED_BODY, { status: 400 });
      }),
    );

    const response = await app.inject({
      method: "POST",
      url: `/v1/github-copilot/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${uniqueGithubToken()}`,
        "x-archestra-virtual-key": passthroughKey,
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4",
        messages: [{ role: "user", content: "hi" }],
      },
    });

    // What Copilot received: the catalogued model name (never a models.id
    // UUID), the exchanged short-lived bearer, and the editor identity.
    expect(upstreamModel).toBe("gpt-4");
    expect(upstreamAuthorization).toBe("Bearer copilot-bearer-test");
    expect(upstreamIntegrationId).toBe("vscode-chat");

    // The deterministic upstream rejection reaches the caller as a 400 with
    // the provider's message intact (not a masked 500).
    expect(response.statusCode, response.body).toBe(400);
    expect(response.body).toContain("The requested model is not supported.");
  });

  test("streaming: the same 400 surfaces instead of a stream", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createTestApp();
    await app.register(githubCopilotProxyRoutes);
    const agent = await makeAgent({ name: "Copilot Proxy Streaming Agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });

    stubTokenExchange();
    server.use(
      http.post(COPILOT_CHAT_COMPLETIONS_URL, () =>
        HttpResponse.json(MODEL_NOT_SUPPORTED_BODY, { status: 400 }),
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: `/v1/github-copilot/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${uniqueGithubToken()}`,
        "x-archestra-virtual-key": passthroughKey,
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      },
    });

    expect(response.statusCode, response.body).toBe(400);
    expect(response.body).toContain("The requested model is not supported.");
  });
});

describe("GitHub Copilot Responses account routing", () => {
  test.for([
    false,
    true,
  ])("completes a Responses request at the exchanged API endpoint (stream=%s)", async (stream, {
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createTestApp();
    await app.register(githubCopilotProxyRoutes);
    const agent = await makeAgent({ name: "Copilot Responses Agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });
    const model = "gpt-5.3-codex";
    const text = "Hello from Copilot";
    const result = {
      id: "resp_test",
      object: "response",
      created_at: 123,
      model,
      status: "completed",
      output: [
        {
          id: "msg_test",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text, annotations: [] }],
        },
      ],
      usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
    };
    let upstreamCalls = 0;
    // Drain MSW's response clone so the SDK can cancel its SSE reader when
    // the proxy stops at response.completed without waiting on the other tee.
    const drainResponse = ({ response }: { response: Response }) => {
      void response.arrayBuffer();
    };
    server.events.on("response:mocked", drainResponse);
    server.use(
      http.get(COPILOT_TOKEN_EXCHANGE_URL, () =>
        HttpResponse.json({
          token: "copilot-responses-bearer",
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          endpoints: { api: "https://api.business.githubcopilot.com" },
        }),
      ),
      http.post("https://api.githubcopilot.com/responses", () =>
        HttpResponse.json(
          {
            error: { message: "", type: "api_not_found_error" },
          },
          { status: 404 },
        ),
      ),
      http.post(
        "https://api.business.githubcopilot.com/responses",
        async ({ request }) => {
          upstreamCalls++;
          expect(request.headers.get("authorization")).toBe(
            "Bearer copilot-responses-bearer",
          );
          expect(request.headers.get("copilot-integration-id")).toBe(
            "vscode-chat",
          );
          expect(await request.json()).toMatchObject({ model, stream });
          if (!stream) return HttpResponse.json(result);
          const events = [
            {
              type: "response.created",
              response: { ...result, status: "in_progress", output: [] },
            },
            {
              type: "response.output_item.added",
              output_index: 0,
              item: { ...result.output[0], content: [] },
            },
            {
              type: "response.output_text.delta",
              output_index: 0,
              content_index: 0,
              item_id: "msg_test",
              delta: text,
            },
            {
              type: "response.output_item.done",
              output_index: 0,
              item: result.output[0],
            },
            { type: "response.completed", response: result },
          ];
          return new HttpResponse(
            events
              .map(
                (event) =>
                  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
              )
              .join(""),
            {
              headers: { "content-type": "text/event-stream" },
            },
          );
        },
      ),
    );
    try {
      const response = await app.inject({
        method: "POST",
        url: `/v1/github-copilot/${agent.id}/responses`,
        headers: {
          authorization: `Bearer ${uniqueGithubToken()}`,
          "x-archestra-virtual-key": passthroughKey,
        },
        payload: { model, input: "Hello", stream },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.body).toContain(text);
      expect(upstreamCalls).toBe(1);
      if (stream) expect(response.body).toContain("response.completed");
      else
        expect(response.json()).toMatchObject({ model, output: result.output });
    } finally {
      server.events.removeListener("response:mocked", drainResponse);
      await app.close();
    }
  });
});

describe("GitHub Copilot chat completion compatibility", () => {
  test.for([
    { envelope: { object: "chat.completion", created: 123 }, status: 200 },
    { envelope: { object: "completion", created: 123 }, status: 200 },
    { envelope: {}, status: 200 },
    { envelope: { object: 42, created: 123 }, status: 500 },
  ])("Model Router validates completion envelopes like the direct proxy: %j", async ({
    envelope,
    status,
  }, {
    makeAgent,
    makeOrganization,
    makeUser,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const app = createTestApp();
    await app.register(githubCopilotProxyRoutes);
    await app.register(modelRouterProxyRoutes);
    const organization = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, organization.id);
    const agent = await makeAgent({
      organizationId: organization.id,
      name: "Copilot Router Compatibility",
      agentType: "llm_proxy",
      isDefault: true,
    });
    const githubToken = uniqueGithubToken();
    const secret = await makeSecret({ secret: { apiKey: githubToken } });
    const providerKey = await makeLlmProviderApiKey(
      organization.id,
      secret.id,
      { provider: "github-copilot", userId: user.id },
    );
    const model = await ModelModel.findByProviderAndModelId(
      "github-copilot",
      "gpt-4",
    );
    if (!model) throw new Error("Copilot fixture model was not created");
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(providerKey.id, [
      model.id,
    ]);
    const { value } = await VirtualApiKeyModel.create({
      organizationId: organization.id,
      name: "Copilot Router Key",
      authorId: user.id,
      ...accessGrants("personal"),
      providerApiKeys: [
        { provider: "github-copilot", providerApiKeyId: providerKey.id },
      ],
    });
    const passthroughKey = await makePassthroughCredential({
      organizationId: organization.id,
      ownerId: user.id,
    });
    stubTokenExchange();
    const toolCall = {
      id: "call_lookup",
      type: "function",
      function: { name: "lookup", arguments: '{"key":"example"}' },
    };
    const completion = {
      ...envelope,
      id: "completion-router-test",
      model: "gpt-4",
      provider_metadata: { region: "synthetic" },
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "Checking the example",
            tool_calls: [toolCall],
          },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    };
    let upstreamCalls = 0;
    server.use(
      http.post(COPILOT_CHAT_COMPLETIONS_URL, async ({ request }) => {
        upstreamCalls++;
        expect(await request.json()).toMatchObject({
          model: "gpt-4",
          stream: false,
        });
        return HttpResponse.json(completion);
      }),
    );
    try {
      for (const path of [
        `/v1/github-copilot/${agent.id}`,
        "/v1/model-router",
        `/v1/model-router/${agent.id}`,
      ]) {
        const direct = path.startsWith("/v1/github-copilot");
        const response = await app.inject({
          method: "POST",
          url: `${path}/chat/completions`,
          headers: {
            authorization: `Bearer ${direct ? githubToken : value}`,
            ...(direct ? { "x-archestra-virtual-key": passthroughKey } : {}),
          },
          payload: {
            model: direct ? "gpt-4" : "github-copilot:gpt-4",
            messages: [{ role: "user", content: "Look up the example" }],
          },
        });
        expect(response.statusCode, `${path}: ${response.body}`).toBe(status);
        if (status === 200) {
          expect(response.json()).toEqual({
            ...completion,
            // A completion without `created` gets the time the proxy
            // received it, as every OpenAI-compatible answer does.
            created:
              "created" in envelope ? envelope.created : expect.any(Number),
            choices: [{ ...completion.choices[0], index: 0 }],
          });
        } else {
          expect(response.json()).toEqual({
            error: {
              message: "Response doesn't match the schema",
              type: "api_internal_server_error",
            },
          });
        }
      }
      expect(upstreamCalls).toBe(3);
    } finally {
      await app.close();
    }
  });

  test("the chat client accepts a completion whose upstream choices omit their indices", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createTestApp();
    await app.register(githubCopilotProxyRoutes);
    const agent = await makeAgent({ name: "Copilot Compatibility Agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });
    stubTokenExchange();
    server.use(
      http.post(COPILOT_CHAT_COMPLETIONS_URL, () =>
        HttpResponse.json({
          id: "completion-test",
          model: "claude-sonnet-5",
          choices: [
            {
              finish_reason: "stop",
              message: { role: "assistant", content: "Hello from Copilot" },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }),
      ),
    );
    const client = createOpenAI({
      apiKey: uniqueGithubToken(),
      baseURL: `http://proxy.test/v1/github-copilot/${agent.id}`,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const response = await app.inject({
          method: "POST",
          url: new URL(request.url).pathname,
          headers: {
            ...Object.fromEntries(request.headers),
            "x-archestra-virtual-key": passthroughKey,
          },
          payload: await request.text(),
        });
        return new Response(response.body, {
          status: response.statusCode,
          headers: { "content-type": "application/json" },
        });
      },
    });
    try {
      const result = await generateText({
        model: client.chat("claude-sonnet-5"),
        prompt: "Hello",
        maxRetries: 0,
      });
      expect(result.text).toBe("Hello from Copilot");
      expect(result.usage).toMatchObject({ inputTokens: 10, outputTokens: 4 });
    } finally {
      await app.close();
    }
  });

  test("fills missing choice indices while preserving upstream indices and tool calls", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createTestApp();
    await app.register(githubCopilotProxyRoutes);
    const agent = await makeAgent({ name: "Copilot Tool Compatibility Agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });
    const toolCall = {
      id: "call_test",
      type: "function",
      function: { name: "lookup", arguments: '{"key":"example"}' },
    };
    stubTokenExchange();
    server.use(
      http.post(COPILOT_CHAT_COMPLETIONS_URL, () =>
        HttpResponse.json({
          id: "completion-test",
          model: "claude-sonnet-5",
          choices: [
            {
              index: 3,
              finish_reason: "stop",
              message: { role: "assistant", content: "First" },
            },
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [toolCall],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }),
      ),
    );
    try {
      const response = await app.inject({
        method: "POST",
        url: `/v1/github-copilot/${agent.id}/chat/completions`,
        headers: {
          authorization: `Bearer ${uniqueGithubToken()}`,
          "x-archestra-virtual-key": passthroughKey,
        },
        payload: {
          model: "claude-sonnet-5",
          messages: [{ role: "user", content: "Hello" }],
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().choices).toMatchObject([
        { index: 3 },
        { index: 1, message: { tool_calls: [toolCall] } },
      ]);
    } finally {
      await app.close();
    }
  });
});

describe("GitHub Copilot streamed finish ordering", () => {
  // Copilot's Gemini models put `role` on the finish chunk that follows the
  // tool call. The tool call is held for policy evaluation, so relaying that
  // finish chunk as it arrives ends the turn before the call is released.
  test("no tool call or content follows a finish_reason when the finish chunk carries a role", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const app = createTestApp();
    await app.register(githubCopilotProxyRoutes);
    const agent = await makeAgent({ name: "Copilot finish ordering" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });
    stubTokenExchange();
    const envelope = { id: "gemini-stream", model: "gemini-4-neon" };
    const upstream = [
      {
        ...envelope,
        created: 1,
        choices: [
          {
            index: 0,
            delta: {
              content: null,
              role: "assistant",
              tool_calls: [
                {
                  function: {
                    arguments: '{"city":"Berlin"}',
                    name: "get_time",
                  },
                  id: "call_time",
                  index: 0,
                  type: "function",
                },
              ],
              reasoning_opaque: "opaque",
            },
          },
        ],
        usage: { completion_tokens: 0, prompt_tokens: 0, total_tokens: 0 },
      },
      {
        ...envelope,
        created: 2,
        choices: [
          {
            finish_reason: "tool_calls",
            index: 0,
            delta: { content: null, role: "assistant" },
          },
        ],
        usage: {
          completion_tokens: 59,
          prompt_tokens: 100,
          total_tokens: 159,
          reasoning_tokens: 40,
        },
      },
    ];
    const drainResponse = ({ response }: { response: Response }) => {
      void response.arrayBuffer();
    };
    server.events.on("response:mocked", drainResponse);
    server.use(
      http.post(
        COPILOT_CHAT_COMPLETIONS_URL,
        () =>
          new HttpResponse(
            `${upstream.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          ),
      ),
    );
    try {
      const response = await app.inject({
        method: "POST",
        url: `/v1/github-copilot/${agent.id}/chat/completions`,
        headers: {
          authorization: `Bearer ${uniqueGithubToken()}`,
          "x-archestra-virtual-key": passthroughKey,
        },
        payload: {
          model: "gemini-4-neon",
          messages: [{ role: "user", content: "What time is it in Berlin?" }],
          stream: true,
          stream_options: { include_usage: true },
          tools: [
            {
              type: "function",
              function: {
                name: "get_time",
                parameters: {
                  type: "object",
                  properties: { city: { type: "string" } },
                  required: ["city"],
                },
              },
            },
          ],
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      const frames = response.body
        .split("\n\n")
        .map((frame) => frame.trim())
        .filter((frame) => frame.startsWith("data: {"))
        .map(
          (frame) =>
            JSON.parse(frame.slice(6)) as {
              choices: Array<{
                finish_reason?: string | null;
                delta?: { content?: string | null; tool_calls?: unknown[] };
              }>;
            },
        );
      const finishes = frames.flatMap((frame, position) =>
        frame.choices[0]?.finish_reason ? [position] : [],
      );
      expect(finishes).toHaveLength(1);
      const [finish] = finishes;
      expect(frames[finish].choices[0].finish_reason).toBe("tool_calls");
      const toolCallFrames = frames.flatMap((frame, position) =>
        frame.choices[0]?.delta?.tool_calls ? [position] : [],
      );
      expect(toolCallFrames.length).toBeGreaterThan(0);
      expect(toolCallFrames.every((position) => position < finish)).toBe(true);
      for (const frame of frames.slice(finish + 1)) {
        expect(frame.choices[0]?.delta?.content ?? null).toBeNull();
        expect(frame.choices[0]?.delta?.tool_calls).toBeUndefined();
      }
    } finally {
      server.events.removeListener("response:mocked", drainResponse);
      await app.close();
    }
  });
});
