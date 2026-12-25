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
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, jsonSchema, streamText, tool } from "ai";
import { eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { attestToolDescription } from "@/archestra-mcp-server/tool-attestation";
import {
  type ModelsDevApiResponse,
  modelsDevClient,
} from "@/clients/models-dev-client";
import db, { schema } from "@/database";
import { createFastifyInstance } from "@/fastify-instance";
import {
  LlmProviderApiKeyModel,
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  RuntimeCredentialConnectionModel,
  RuntimeCredentialDefinitionModel,
  VirtualApiKeyModel,
} from "@/models";
import InteractionModel from "@/models/interaction";
import InteractionBillingModel from "@/models/interaction-billing";
import LimitModel from "@/models/limit";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { appendSessionReceipt } from "@/openappa/session-token";
import { encodeGithubAppReference } from "@/services/github-app-copilot-token";
import { modelSyncService } from "@/services/model-sync";
import captured from "@/services/vendor-published-pricing.test-data.json";
import {
  accessGrants,
  afterEach,
  beforeEach,
  describe,
  expect,
  type TestFixtures,
  test,
} from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { makePassthroughCredential } from "@/test/llm-proxy-credentials";
import { useMswServer } from "@/test/msw";
import { GithubCopilot } from "@/types";
import { drainBackgroundWork } from "@/utils/background-work";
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
  test.for([false, true])(
    "completes a Responses request at the exchanged API endpoint (stream=%s)",
    async (stream, { makeAgent, makeMember, makeUser }) => {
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
          expect(response.json()).toMatchObject({
            model,
            output: result.output,
          });
      } finally {
        server.events.removeListener("response:mocked", drainResponse);
        await app.close();
      }
    },
  );
});

describe("GitHub Copilot chat completion compatibility", () => {
  test.for([
    { envelope: { object: "chat.completion", created: 123 }, status: 200 },
    { envelope: { object: "completion", created: 123 }, status: 200 },
    { envelope: {}, status: 200 },
    { envelope: { object: 42, created: 123 }, status: 500 },
  ])(
    "Model Router validates completion envelopes like the direct proxy: %j",
    async (
      { envelope, status },
      {
        makeAgent,
        makeOrganization,
        makeUser,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
      },
    ) => {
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
    },
  );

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

describe("GitHub Copilot overlapping Responses items", () => {
  test("the AI SDK closes message text before receiving the buffered tool call", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const app = createTestApp();
    await app.register(githubCopilotProxyRoutes);
    const agent = await makeAgent({ name: "Overlapping Responses proof" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });
    stubTokenExchange();
    const text = "I will check the time.";
    const message = {
      type: "message",
      id: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    };
    const call = {
      type: "function_call",
      id: "function",
      call_id: "call_time",
      name: "get_time",
      arguments: '{"city":"Tokyo"}',
      status: "completed",
    };
    const result = {
      id: "response",
      object: "response",
      model: "grok-4.6",
      created_at: 1,
      status: "completed",
      output: [message, call],
      usage: { input_tokens: 10, output_tokens: 8, total_tokens: 18 },
    };
    const events = [
      {
        type: "response.created",
        response: { ...result, status: "in_progress", output: [] },
      },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...message, status: "in_progress", content: [] },
      },
      {
        type: "response.content_part.added",
        output_index: 0,
        content_index: 0,
        item_id: "raw-1",
        part: { type: "output_text", text: "", annotations: [] },
      },
      {
        type: "response.output_text.delta",
        output_index: 0,
        content_index: 0,
        item_id: "raw-2",
        delta: text,
      },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { ...call, status: "in_progress", arguments: "" },
      },
      {
        type: "response.function_call_arguments.delta",
        output_index: 1,
        item_id: "raw-3",
        delta: call.arguments,
      },
      {
        type: "response.function_call_arguments.done",
        output_index: 1,
        item_id: "raw-4",
        arguments: call.arguments,
      },
      {
        type: "response.output_item.done",
        output_index: 1,
        item: { ...call, id: "raw-5" },
      },
      {
        type: "response.output_text.done",
        output_index: 0,
        content_index: 0,
        item_id: "raw-6",
        text,
      },
      {
        type: "response.content_part.done",
        output_index: 0,
        content_index: 0,
        item_id: "raw-7",
        part: message.content[0],
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { ...message, id: "raw-8" },
      },
      { type: "response.completed", response: result },
    ].map((event, sequence_number) => ({ ...event, sequence_number }));
    const drainResponse = ({ response }: { response: Response }) => {
      void response.arrayBuffer();
    };
    server.events.on("response:mocked", drainResponse);
    server.use(
      http.post(
        "https://api.githubcopilot.com/responses",
        () =>
          new HttpResponse(
            events
              .map(
                (event) =>
                  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
              )
              .join(""),
            { headers: { "content-type": "text/event-stream" } },
          ),
      ),
    );
    let outbound = "";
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
        expect(response.statusCode, response.body).toBe(200);
        outbound = response.body;
        return new Response(response.body, {
          status: response.statusCode,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    try {
      const answer = streamText({
        model: client.responses("grok-4.6"),
        prompt: "Check Tokyo time.",
        maxRetries: 0,
        tools: {
          get_time: tool({
            inputSchema: jsonSchema<{ city: string }>({
              type: "object",
              properties: { city: { type: "string" } },
              required: ["city"],
            }),
          }),
        },
      });
      const parts = [];
      for await (const part of answer.fullStream) parts.push(part);
      expect(parts.filter((part) => part.type === "error")).toEqual([]);
      expect(await answer.text).toBe(text);
      expect(await answer.toolCalls).toMatchObject([
        {
          toolCallId: "call_time",
          toolName: "get_time",
          input: { city: "Tokyo" },
        },
      ]);
      const frames = outbound.split("\n\n").flatMap((frame) => {
        const data = frame
          .split("\n")
          .find((line) => line.startsWith("data: {"));
        return data ? [JSON.parse(data.slice(6))] : [];
      });
      expect(
        frames
          .filter((event) =>
            [
              "response.output_text.done",
              "response.content_part.done",
            ].includes(event.type),
          )
          .map((event) => event.item_id),
      ).toEqual(["message", "message"]);
      expect(
        frames
          .filter(
            (event) =>
              event.type === "response.output_item.done" &&
              event.item.type === "message",
          )
          .map((event) => event.item.id),
      ).toEqual(["message"]);
      await drainBackgroundWork();
      const [log] = await db
        .select()
        .from(schema.interactionsTable)
        .where(eq(schema.interactionsTable.profileId, agent.id));
      expect(log.response).toMatchObject({
        status: "completed",
        output: [message, call],
      });
    } finally {
      server.events.removeListener("response:mocked", drainResponse);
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
      await app.close();
    }
  });
});

describe("GitHub Copilot long-context accounting", () => {
  // Real Fastify, SDK, catalog sync, migrated PGlite, receipts and limit settlement.
  // Only provider HTTP is controlled: these are accounting proofs, not GitHub invoices.
  setupTestCacheManager();
  // Drain MSW's cloned SSE responses so cancellation can complete on both tees.
  const drainResponse = ({ response }: { response: Response }) => {
    void response.arrayBuffer();
  };
  beforeEach(() => {
    server.events.on("response:mocked", drainResponse);
  });
  const apps: ReturnType<typeof createFastifyInstance>[] = [];
  afterEach(async () => {
    await drainBackgroundWork();
    for (const app of apps.splice(0)) await app.close();
    modelsDevClient.clearFetchCache();
    server.events.removeListener("response:mocked", drainResponse);
  });

  type Fixtures = Pick<
    TestFixtures,
    | "makeOrganization"
    | "makeAgent"
    | "makeUser"
    | "makeMember"
    | "makeSecret"
    | "makeLlmProviderApiKey"
  >;
  type CapturedCost = {
    input?: number;
    output?: number;
    cache_read?: number;
    cache_write?: number;
    tiers?: Array<{
      input?: number;
      output?: number;
      cache_read?: number;
      cache_write?: number;
      tier: { size: number };
    }>;
  };
  async function setup(f: Fixtures, syncInitially = true) {
    const org = await f.makeOrganization();
    const user = await f.makeUser();
    await f.makeMember(user.id, org.id);
    const agent = await f.makeAgent({
      organizationId: org.id,
      agentType: "llm_proxy",
      isDefault: true,
    });
    const token = uniqueGithubToken();
    stubTokenExchange();
    const key = syncInitially
      ? await f.makeLlmProviderApiKey(
          org.id,
          (await f.makeSecret({ secret: { apiKey: token } })).id,
          { provider: "github-copilot", userId: user.id },
        )
      : null;
    const passthrough = await makePassthroughCredential({
      organizationId: org.id,
      ownerId: user.id,
    });
    const cap = await LimitModel.create({
      entityType: "organization",
      entityId: org.id,
      limitType: "token_cost",
      limitValue: 100,
      model: null,
      lastCleanup: new Date(),
    });
    let catalog: ModelsDevApiResponse = structuredClone(
      captured.catalog,
    ) as ModelsDevApiResponse;
    let prompt = 1;
    let read = 0;
    let write = 0;
    let upstreamCalls = 0;
    server.use(
      http.get("https://models.dev/api.json", () => HttpResponse.json(catalog)),
      http.get("https://api.githubcopilot.com/models", () =>
        HttpResponse.json({
          data: Object.keys(captured.catalog["github-copilot"].models).map(
            (id) => ({
              id,
              capabilities: {
                type: "chat",
                limits: { max_context_window_tokens: 1_000_000 },
              },
              supported_endpoints: ["/chat/completions", "/responses"],
            }),
          ),
        }),
      ),
      http.post(
        "https://api.githubcopilot.com/chat/completions",
        async ({ request }) => {
          const body = (await request.json()) as {
            model: string;
            messages: unknown[];
            stream?: boolean;
          };
          if (!body.messages?.length)
            return HttpResponse.json(
              {
                error: {
                  message: "messages must be non-empty",
                  type: "api_validation_error",
                },
              },
              { status: 400 },
            );
          upstreamCalls++;
          const usage = {
            prompt_tokens: prompt,
            completion_tokens: 4,
            total_tokens: prompt + 4,
            prompt_tokens_details: {
              cached_tokens: read,
              cache_write_tokens: write,
            },
          };
          const envelope = {
            id: `chatcmpl-${randomUUID()}`,
            object: "chat.completion",
            created: 1,
            model: body.model,
          };
          if (!body.stream)
            return HttpResponse.json({
              ...envelope,
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "OK" },
                  finish_reason: "stop",
                },
              ],
              usage,
            });
          return new HttpResponse(
            `${[
              {
                ...envelope,
                object: "chat.completion.chunk",
                choices: [
                  {
                    index: 0,
                    delta: { role: "assistant", content: "OK" },
                    finish_reason: null,
                  },
                ],
              },
              {
                ...envelope,
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                usage,
              },
            ]
              .map((e) => `data: ${JSON.stringify(e)}\n\n`)
              .join("")}data: [DONE]\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      ),
      http.post(
        "https://api.githubcopilot.com/responses",
        async ({ request }) => {
          const body = (await request.json()) as {
            model: string;
            input?: string;
            stream?: boolean;
          };
          if (!body.input)
            return HttpResponse.json(
              { error: { message: "input required" } },
              { status: 400 },
            );
          upstreamCalls++;
          const result = {
            id: `resp-${randomUUID()}`,
            object: "response",
            created_at: 1,
            status: "completed",
            model: body.model,
            output: [
              {
                id: "msg_test",
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "OK", annotations: [] }],
              },
            ],
            usage: {
              input_tokens: prompt,
              output_tokens: 4,
              total_tokens: prompt + 4,
              input_tokens_details: {
                cached_tokens: read,
                cache_write_tokens: write,
              },
            },
          };
          if (!body.stream) return HttpResponse.json(result);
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
              delta: "OK",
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
              .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
              .join(""),
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      ),
    );
    const sync = async (forceRefresh = false) => {
      if (!key) throw new Error("This fixture has no stored provider key");
      modelsDevClient.clearFetchCache();
      return modelSyncService.syncModelsForApiKey({
        apiKeyId: key.id,
        provider: "github-copilot",
        apiKeyValue: token,
        forceRefresh,
      });
    };
    if (syncInitially) await sync();
    const storedKey = key
      ? (
          await VirtualApiKeyModel.create({
            organizationId: org.id,
            name: "Published schedule proof",
            authorId: user.id,
            ...accessGrants("personal"),
            providerApiKeys: [
              { provider: "github-copilot", providerApiKeyId: key.id },
            ],
          })
        ).value
      : null;
    const app = createFastifyInstance();
    apps.push(app);
    await app.register(githubCopilotProxyRoutes);
    await app.register(modelRouterProxyRoutes);
    return {
      cap,
      agent,
      sync,
      changeCatalog: (next: ModelsDevApiResponse) => {
        catalog = next;
      },
      catalog,
      calls: () => upstreamCalls,
      async send(
        model: string,
        tokens: number,
        options: {
          read?: number;
          write?: number;
          stream?: boolean;
          responses?: boolean;
          storedKey?: boolean;
        } = {},
      ) {
        prompt = tokens;
        read = options.read ?? 0;
        write = options.write ?? 0;
        const response = await app.inject({
          method: "POST",
          url: `/v1/${options.storedKey ? "model-router" : "github-copilot"}/${agent.id}/${options.responses ? "responses" : "chat/completions"}`,
          headers: options.storedKey
            ? { authorization: `Bearer ${storedKey}` }
            : {
                authorization: `Bearer ${token}`,
                "x-archestra-virtual-key": passthrough,
              },
          payload: options.responses
            ? {
                model: options.storedKey ? `github-copilot:${model}` : model,
                input: "Say OK.",
                max_output_tokens: 4,
                stream: options.stream ?? false,
              }
            : {
                model: options.storedKey ? `github-copilot:${model}` : model,
                messages: [{ role: "user", content: "Say OK." }],
                max_tokens: 4,
                stream: options.stream ?? false,
              },
        });
        await drainBackgroundWork();
        return response;
      },
    };
  }

  test.for([
    { finishTokens: 4, trailingTokens: undefined },
    { finishTokens: 4, trailingTokens: 5 },
    { finishTokens: 0, trailingTokens: 5 },
  ])(
    "per-chunk usage preserves the reply and settles final accounting: %j",
    async (
      { finishTokens, trailingTokens },
      {
        makeOrganization,
        makeAgent,
        makeUser,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
      },
    ) => {
      const c = await setup({
        makeOrganization,
        makeAgent,
        makeUser,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const model = "claude-haiku-5.5";
      const envelope = {
        id: "cumulative-usage",
        object: "chat.completion.chunk",
        created: 1,
        model,
      };
      const usage = (prompt: number, completion: number) => ({
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
      });
      const chunks = [
        {
          ...envelope,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                content: null,
                reasoning_text: "Thinking",
              },
              finish_reason: null,
            },
          ],
          usage: usage(0, 0),
        },
        {
          ...envelope,
          choices: [
            { index: 0, delta: { content: "Hello" }, finish_reason: null },
          ],
          usage: usage(0, 0),
        },
        {
          ...envelope,
          choices: [
            { index: 0, delta: { content: " world" }, finish_reason: null },
          ],
          usage: usage(12, 2),
        },
        {
          ...envelope,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: usage(20, finishTokens),
        },
        ...(trailingTokens === undefined
          ? []
          : [{ ...envelope, choices: [], usage: usage(20, trailingTokens) }]),
      ];
      server.use(
        http.post(
          COPILOT_CHAT_COMPLETIONS_URL,
          () =>
            new HttpResponse(
              `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
              { headers: { "content-type": "text/event-stream" } },
            ),
        ),
      );
      const response = await c.send(model, 20, { stream: true });
      expect(response.statusCode, response.body).toBe(200);
      const frames = response.body
        .split("\n\n")
        .filter((frame) => frame.startsWith("data: {"))
        .map((frame) => JSON.parse(frame.slice(6)));
      expect(
        frames
          .map((frame) => frame.choices?.[0]?.delta?.content ?? "")
          .join(""),
      ).toBe("Hello world");
      const finalTokens = trailingTokens ?? finishTokens;
      expect(frames.at(-1).usage).toMatchObject({
        prompt_tokens: 20,
        completion_tokens: finalTokens,
      });
      expect(response.body.match(/data: \[DONE\]/g)).toHaveLength(1);
      const [log] = await db
        .select()
        .from(schema.interactionsTable)
        .where(eq(schema.interactionsTable.profileId, c.agent.id));
      expect(log).toMatchObject({ inputTokens: 20, outputTokens: finalTokens });
      expect(log.response).toMatchObject({
        choices: [{ message: { content: "Hello world" } }],
      });
      const rates = c.catalog["github-copilot"].models[model]
        .cost as CapturedCost;
      const expectedCost =
        (20 * (rates.input ?? 0) + finalTokens * (rates.output ?? 0)) /
        1_000_000;
      expect(log.cost).toBe(expectedCost.toFixed(10));
      const [receipt] = await InteractionBillingModel.findMany([log.id]);
      expect(receipt.usage).toMatchObject({
        status: "complete",
        cost: log.cost,
      });
      expect(
        (await LimitModel.getModelUsageBreakdowns([c.cap.id])).get(
          c.cap.id,
        )?.[0].cost,
      ).toBeCloseTo(Number(log.cost), 10);
    },
  );

  const boundaryCases = [
    {
      model: "claude-haiku-5.5",
      threshold: 100_000,
      stream: false,
      responses: false,
    },
    {
      model: "claude-haiku-5.5",
      threshold: 100_000,
      stream: true,
      responses: false,
    },
    { model: "grok-4.7", threshold: 200_000, stream: true, responses: false },
    {
      model: "gpt-5.6-luna",
      threshold: 200_000,
      stream: false,
      responses: true,
    },
    { model: "gpt-6.1-sol", threshold: 272_000, stream: true, responses: true },
    {
      model: "gpt-6.1-terra",
      threshold: 272_000,
      stream: false,
      responses: true,
    },
  ];

  test.for(boundaryCases)(
    "settles published prices for %j at exact prompt boundaries",
    async (
      scenario,
      {
        makeOrganization,
        makeAgent,
        makeUser,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
      },
    ) => {
      const c = await setup({
        makeOrganization,
        makeAgent,
        makeUser,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const catalogModel = c.catalog["github-copilot"].models[scenario.model];
      const cost = catalogModel.cost as CapturedCost;
      const tier = cost.tiers?.[0];
      expect(tier?.tier.size).toBe(scenario.threshold);
      let total = 0;
      const read = 500;
      const write = cost.cache_write === undefined ? 0 : 100;
      for (const prompt of [
        scenario.threshold - 1,
        scenario.threshold,
        scenario.threshold + 1,
      ]) {
        const rates = prompt > scenario.threshold ? tier : cost;
        if (!rates) throw new Error("Missing captured tier");
        const expected =
          ((prompt - read - write) * (rates.input ?? 0) +
            read * (rates.cache_read ?? 0) +
            write * (rates.cache_write ?? 0) +
            4 * (rates.output ?? 0)) /
          1_000_000;
        const response = await c.send(scenario.model, prompt, {
          ...scenario,
          read,
          write,
        });
        expect(response.statusCode, response.body).toBe(200);
        const logs = await db
          .select()
          .from(schema.interactionsTable)
          .where(eq(schema.interactionsTable.profileId, c.agent.id));
        const log = logs.find(
          (row) => row.inputTokens === prompt - read - write,
        );
        expect(log?.cost).toBe(expected.toFixed(10));
        expect(log?.cacheReadTokens).toBe(read);
        expect(log?.cacheWriteTokens).toBe(write);
        const [receipt] = await InteractionBillingModel.findMany([
          log?.id ?? "",
        ]);
        expect(receipt.usage.status).toBe("complete");
        expect(receipt.usage.cost).toBe(expected.toFixed(10));
        expect(Number(receipt.usage.components[0].prices.input)).toBe(
          rates.input,
        );
        expect(Number(receipt.usage.components[0].prices.output)).toBe(
          rates.output,
        );
        total += expected;
        expect(
          (await LimitModel.getModelUsageBreakdowns([c.cap.id])).get(
            c.cap.id,
          )?.[0].cost,
        ).toBeCloseTo(total, 10);
      }
      if (total <= 1) return; // Spend limits are whole USD; exercise denial once these small fixtures reach one dollar.
      await LimitModel.patch(c.cap.id, { limitValue: 1 });
      const before = c.calls();
      expect(
        (await c.send(scenario.model, scenario.threshold + 1, scenario))
          .statusCode,
      ).toBe(402);
      expect(c.calls()).toBe(before);
    },
  );

  test("catalog changes preserve published pricing and settled history; no-tier usage and replay settle correctly", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const c = await setup({
      makeOrganization,
      makeAgent,
      makeUser,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const noTier = c.catalog["github-copilot"].models["gpt-5-mini"].cost;
    expect((await c.send("gpt-5-mini", 300_001)).statusCode).toBe(200);
    const [ordinaryLog] = await db
      .select()
      .from(schema.interactionsTable)
      .where(eq(schema.interactionsTable.model, "gpt-5-mini"));
    expect(ordinaryLog.cost).toBe(
      (
        (300_001 * (noTier?.input ?? 0) + 4 * (noTier?.output ?? 0)) /
        1e6
      ).toFixed(10),
    );
    const id = "claude-haiku-5.5";
    const row = await ModelModel.findByProviderAndModelId("github-copilot", id);
    if (!row) throw new Error("Missing synced model");
    expect(
      (await c.send(id, 100_001, { read: 500, write: 100 })).statusCode,
    ).toBe(200);
    const [original] = await db
      .select()
      .from(schema.interactionsTable)
      .where(eq(schema.interactionsTable.model, id));
    const [receipt] = await InteractionBillingModel.findMany([original.id]);
    const counters = await db.select().from(schema.limitBillingUsageTable);
    const legacyCounters = await db.select().from(schema.limitModelUsageTable);
    const next = structuredClone(c.catalog);
    const cost = next["github-copilot"].models[id].cost as CapturedCost;
    if (!cost?.tiers?.[0]) throw new Error("Missing captured tier");
    cost.tiers[0].input = 0.7;
    c.changeCatalog(next);
    await c.sync();
    delete cost.tiers;
    cost.input = 99;
    await c.sync();
    expect(
      Number(
        ModelModel.getEffectivePricing(
          await ModelModel.findById(row.id),
          id,
          "github-copilot",
          100_001,
        ).pricePerMillionInput,
      ),
    ).toBe(0.5);
    expect(await InteractionBillingModel.findMany([original.id])).toEqual([
      receipt,
    ]);
    expect(await db.select().from(schema.limitBillingUsageTable)).toEqual(
      counters,
    );
    expect(await db.select().from(schema.limitModelUsageTable)).toEqual(
      legacyCounters,
    );
    expect(
      (
        await db
          .select()
          .from(schema.interactionsTable)
          .where(eq(schema.interactionsTable.id, original.id))
      )[0].cost,
    ).toBe(original.cost);
    await InteractionModel.create({
      ...original,
      billingUsage: receipt.usage,
      billingAttribution: {
        organizationId: c.agent.organizationId,
        environmentId: c.agent.environmentId,
        entities: receipt.entities ?? [],
      },
    });
    expect(await db.select().from(schema.limitBillingUsageTable)).toEqual(
      counters,
    );
  });

  test("custom prices win in actual proxy receipts without importing a surcharge", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const c = await setup({
      makeOrganization,
      makeAgent,
      makeUser,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const model = "claude-haiku-5.5";
    const row = await ModelModel.findByProviderAndModelId(
      "github-copilot",
      model,
    );
    if (!row) throw new Error("Missing synced model");
    const verify = async (
      prompt: number,
      rates: [number, number, number, number],
    ) => {
      expect(
        (await c.send(model, prompt, { read: 500, write: 100 })).statusCode,
      ).toBe(200);
      const logs = await db
        .select()
        .from(schema.interactionsTable)
        .where(eq(schema.interactionsTable.profileId, c.agent.id));
      const log = logs.find((item) => item.inputTokens === prompt - 600);
      const expected =
        ((prompt - 600) * rates[0] +
          4 * rates[1] +
          500 * rates[2] +
          100 * rates[3]) /
        1e6;
      expect(log?.cost).toBe(expected.toFixed(10));
      const [receipt] = await InteractionBillingModel.findMany([log?.id ?? ""]);
      expect(receipt.usage.cost).toBe(expected.toFixed(10));
    };
    await ModelModel.update(row.id, {
      customPricePerMillionInput: "0.03",
      customPricePerMillionOutput: "0.07",
    });
    await verify(100_001, [0.03, 0.07, 0.05, 0.625]);
    await ModelModel.update(row.id, {
      customPricePerMillionInput: null,
      customPricePerMillionOutput: null,
      customPricePerMillionCacheRead: "0.02",
      customPricePerMillionCacheWrite: "0.04",
    });
    await verify(100_002, [0.5, 2.5, 0.02, 0.04]);
    await ModelModel.update(row.id, {
      longContextThreshold: 150_000,
      longContextPricePerMillionInput: "2",
      longContextPricePerMillionOutput: "3",
      longContextPricePerMillionCacheRead: "0.2",
      longContextPricePerMillionCacheWrite: "2.5",
    });
    await verify(120_000, [0.1, 0.5, 0.02, 0.04]);
    await verify(150_001, [2, 3, 0.2, 2.5]);
    await ModelModel.update(row.id, {
      customPricePerMillionCacheRead: null,
      customPricePerMillionCacheWrite: null,
      longContextThreshold: null,
      longContextPricePerMillionInput: null,
      longContextPricePerMillionOutput: null,
      longContextPricePerMillionCacheRead: null,
      longContextPricePerMillionCacheWrite: null,
    });
    await verify(100_003, [0.5, 2.5, 0.05, 0.625]);
  });

  test("existing rows and raw passthrough use the published schedule without a catalog", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const c = await setup(
      {
        makeOrganization,
        makeAgent,
        makeUser,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
      },
      false,
    );
    c.changeCatalog({});
    const old = await ModelModel.ensureModelExists(
      "gpt-6.1-sol",
      "github-copilot",
    );
    expect(old).not.toBeNull();
    for (const [model, tokens, expected] of [
      ["claude-haiku-5.5", 100_001, "0.0497980000"],
      ["gpt-6.1-sol", 272_001, "1.0862640000"],
    ] as const) {
      expect(
        (await c.send(model, tokens, { read: 500, write: 100 })).statusCode,
      ).toBe(200);
      const [log] = await db
        .select()
        .from(schema.interactionsTable)
        .where(eq(schema.interactionsTable.model, model));
      expect(log.cost).toBe(expected);
      const [receipt] = await InteractionBillingModel.findMany([log.id]);
      expect(receipt.usage.cost).toBe(expected);
      expect(receipt.usage.components[0].prices.source).toBe("provider");
    }
    expect(await db.select().from(schema.llmProviderApiKeysTable)).toEqual([]);
  });

  test("stored-key model-router and raw passthrough settle the same published quote", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const c = await setup({
      makeOrganization,
      makeAgent,
      makeUser,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
    });
    c.changeCatalog({});
    modelsDevClient.clearFetchCache();
    for (const storedKey of [true, false]) {
      const response = await c.send("claude-haiku-5.5", 100_001, {
        read: 500,
        write: 100,
        storedKey,
      });
      expect(response.statusCode, response.body).toBe(200);
    }
    const logs = await db
      .select()
      .from(schema.interactionsTable)
      .where(eq(schema.interactionsTable.profileId, c.agent.id));
    expect(logs).toHaveLength(2);
    expect(logs.map((row) => row.cost)).toEqual([
      "0.0497980000",
      "0.0497980000",
    ]);
    const receipts = await InteractionBillingModel.findMany(
      logs.map((row) => row.id),
    );
    expect(receipts.map((row) => row.usage.cost)).toEqual([
      "0.0497980000",
      "0.0497980000",
    ]);
    expect(
      (await LimitModel.getModelUsageBreakdowns([c.cap.id])).get(c.cap.id)?.[0]
        .cost,
    ).toBeCloseTo(0.099596, 10);
  });
});

describe("GitHub Copilot native Messages", () => {
  setupTestCacheManager();
  test.for(["passthrough", "virtual"])(
    "preserves signed history and Copilot usage with %s credentials without a pool",
    async (
      credential,
      { makeAgent, makeUser, makeMember, makeSecret, makeLlmProviderApiKey },
    ) => {
      const app = createTestApp();
      await app.register(githubCopilotProxyRoutes);
      const agent = await makeAgent({
        name: "Native Messages",
        agentType: "llm_proxy",
        isDefault: true,
      });
      const owner = await makeUser();
      await makeMember(owner.id, agent.organizationId, { role: "member" });
      const passthroughKey = await makePassthroughCredential({
        organizationId: agent.organizationId,
        ownerId: owner.id,
      });
      const model = "claude-sonnet-4.5";
      const storedModel = await ModelModel.create({
        externalId: `github-copilot/${model}`,
        provider: "github-copilot",
        modelId: model,
        inputModalities: ["text"],
        outputModalities: ["text"],
      });
      await ModelModel.update(storedModel.id, {
        customPricePerMillionInput: "3",
        customPricePerMillionOutput: "15",
        customPricePerMillionCacheRead: "0.3",
      });
      const cap = await LimitModel.create({
        entityType: "organization",
        entityId: agent.organizationId,
        limitType: "token_cost",
        limitValue: 100,
        model: null,
        lastCleanup: new Date(),
      });
      const githubToken = uniqueGithubToken();
      const secret = await makeSecret({ secret: { apiKey: githubToken } });
      const providerKey = await makeLlmProviderApiKey(
        agent.organizationId,
        secret.id,
        { provider: "github-copilot", userId: owner.id },
      );
      await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(providerKey.id, [
        storedModel.id,
      ]);
      const { value: virtualKey } = await VirtualApiKeyModel.create({
        organizationId: agent.organizationId,
        name: "Native Copilot",
        authorId: owner.id,
        ...accessGrants("personal"),
        providerApiKeys: [
          { provider: "github-copilot", providerApiKeyId: providerKey.id },
        ],
      });
      stubTokenExchange();
      const messages = [
        { role: "user", content: "Read the file" },
        {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "Inspecting",
              signature: "signed-history",
            },
            {
              type: "tool_use",
              id: "call_read",
              name: "read",
              input: { path: "example.txt" },
            },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "call_read", content: "hello" },
          ],
        },
      ];
      let upstream: Record<string, unknown> | undefined;
      server.use(
        http.post(
          "https://api.githubcopilot.com/v1/messages",
          async ({ request }) => {
            expect(request.headers.get("authorization")).toBe(
              "Bearer copilot-bearer-test",
            );
            expect(request.headers.get("x-api-key")).toBeNull();
            expect(request.headers.get("openai-intent")).toBe("messages-proxy");
            upstream = (await request.json()) as Record<string, unknown>;
            return HttpResponse.json({
              id: "msg_native",
              type: "message",
              role: "assistant",
              model,
              content: [
                {
                  type: "thinking",
                  thinking: "Done",
                  signature: "signed-result",
                },
                { type: "text", text: "hello" },
              ],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: {
                input_tokens: 12,
                output_tokens: 3,
                cache_read_input_tokens: 2,
              },
            });
          },
        ),
      );
      try {
        const headers = {
          "x-api-key": credential === "virtual" ? virtualKey : githubToken,
          "anthropic-version": "2023-06-01",
          ...(credential === "passthrough"
            ? { "x-archestra-virtual-key": passthroughKey }
            : {}),
        };
        const response = await app.inject({
          method: "POST",
          url: `/v1/github-copilot/${agent.id}/v1/messages`,
          headers,
          payload: {
            model,
            max_tokens: 128,
            messages,
            thinking: { type: "enabled", budget_tokens: 1024 },
            tools: [
              {
                name: "read",
                input_schema: {
                  type: "object",
                  properties: { path: { type: "string" } },
                },
              },
            ],
          },
        });
        expect(response.statusCode, response.body).toBe(200);
        expect(upstream?.messages).toEqual(messages);
        expect(upstream?.thinking).toEqual({
          type: "enabled",
          budget_tokens: 1024,
        });
        expect(response.json().content[0]).toEqual({
          type: "thinking",
          thinking: "Done",
          signature: "signed-result",
        });
        await drainBackgroundWork();
        const [log] = await db
          .select()
          .from(schema.interactionsTable)
          .where(eq(schema.interactionsTable.profileId, agent.id));
        expect(log).toMatchObject({
          type: "github-copilot:messages",
          model,
          inputTokens: 12,
          outputTokens: 3,
        });
        const expectedCost = ((12 * 3 + 3 * 15 + 2 * 0.3) / 1_000_000).toFixed(
          10,
        );
        expect(log.cost).toBe(expectedCost);
        const [receipt] = await InteractionBillingModel.findMany([log.id]);
        expect(receipt.usage).toMatchObject({
          status: "complete",
          cost: expectedCost,
        });
        expect(
          (await LimitModel.getModelUsageBreakdowns([cap.id])).get(cap.id)?.[0]
            .cost,
        ).toBeCloseTo(Number(expectedCost), 10);
        let countCalls = 0;
        server.use(
          http.post(
            "https://api.githubcopilot.com/v1/messages/count_tokens",
            async ({ request }) => {
              countCalls++;
              expect(request.headers.get("authorization")).toBe(
                "Bearer copilot-bearer-test",
              );
              expect(request.headers.get("x-api-key")).toBeNull();
              expect(request.headers.get("openai-intent")).toBe(
                "messages-proxy",
              );
              expect(request.headers.get("anthropic-beta")).toBe(
                "interleaved-thinking-2025-05-14",
              );
              expect(await request.json()).toEqual({ model, messages });
              return HttpResponse.json({ input_tokens: 42 });
            },
          ),
        );
        // Token counting stays available even when generation has no budget left.
        await LimitModel.patch(cap.id, { limitValue: 0 });
        for (const url of [
          `/v1/github-copilot/${agent.id}/v1/messages/count_tokens`,
          "/v1/github-copilot/v1/messages/count_tokens",
        ]) {
          const count = await app.inject({
            method: "POST",
            url,
            headers: {
              ...headers,
              "anthropic-beta": "interleaved-thinking-2025-05-14",
            },
            payload: { model, messages },
          });
          expect(count.statusCode, count.body).toBe(200);
          expect(count.json()).toEqual({ input_tokens: 42 });
        }
        expect(countCalls).toBe(2);
        await drainBackgroundWork();
        expect(
          await db
            .select()
            .from(schema.interactionsTable)
            .where(eq(schema.interactionsTable.profileId, agent.id)),
        ).toHaveLength(1);
        expect(
          (await LimitModel.getModelUsageBreakdowns([cap.id])).get(cap.id)?.[0]
            .cost,
        ).toBeCloseTo(Number(expectedCost), 10);
        // Hidden models and invalid platform credentials are rejected before HTTP.
        await ModelModel.update(storedModel.id, { ignored: true });
        const denied = await app.inject({
          method: "POST",
          url: `/v1/github-copilot/${agent.id}/v1/messages/count_tokens`,
          headers,
          payload: { model, messages },
        });
        expect(denied.statusCode).toBe(403);
        const invalid = await app.inject({
          method: "POST",
          url: `/v1/github-copilot/${agent.id}/v1/messages/count_tokens`,
          headers: {
            "x-api-key": "archestra_invalid_count_key",
            "anthropic-version": "2023-06-01",
          },
          payload: { model, messages },
        });
        expect(invalid.statusCode, invalid.body).toBe(401);
        expect(countCalls).toBe(2);
        await ModelModel.update(storedModel.id, { ignored: false });
        const policyKey = {
          organizationId: agent.organizationId,
          resource: "llmModel" as const,
          scope: storedModel.id,
        };
        const existingPolicy =
          await ResourcePermissionPolicyModel.find(policyKey);
        const restrictedPolicy = await ResourcePermissionPolicyModel.replace({
          ...policyKey,
          revision: existingPolicy?.revision ?? 0,
          grants: [
            {
              subject: { type: "user", id: randomUUID() },
              actions: ["read", "use"],
            },
          ],
        });
        for (const restrictedModel of [model, `${model}[1m]`]) {
          const restricted = await app.inject({
            method: "POST",
            url: `/v1/github-copilot/${agent.id}/v1/messages/count_tokens`,
            headers,
            payload: { model: restrictedModel, messages },
          });
          expect(restricted.statusCode, restricted.body).toBe(403);
        }
        expect(countCalls).toBe(2);
        if (!restrictedPolicy)
          throw new Error("Failed to restrict model access");
        await ResourcePermissionPolicyModel.replace({
          ...policyKey,
          revision: restrictedPolicy.revision,
          grants: [
            {
              subject: { type: "user", id: owner.id },
              actions: ["read", "use"],
            },
          ],
        });
        const suffixed = await app.inject({
          method: "POST",
          url: `/v1/github-copilot/${agent.id}/v1/messages/count_tokens`,
          headers: {
            ...headers,
            "anthropic-beta": "interleaved-thinking-2025-05-14",
          },
          payload: { model: `${model}[1m]`, messages },
        });
        expect(suffixed.statusCode, suffixed.body).toBe(200);
        expect(suffixed.json()).toEqual({ input_tokens: 42 });
        expect(countCalls).toBe(3);

        server.use(
          http.post(
            "https://api.githubcopilot.com/v1/messages/count_tokens",
            () =>
              HttpResponse.json(
                {
                  error: {
                    type: "invalid_request_error",
                    message: "Counting unsupported for this model",
                  },
                },
                { status: 400 },
              ),
          ),
        );
        const failure = await app.inject({
          method: "POST",
          url: `/v1/github-copilot/${agent.id}/v1/messages/count_tokens`,
          headers,
          payload: { model, messages },
        });
        expect(failure.statusCode).toBe(400);
        expect(failure.json()).toEqual({
          error: {
            type: "invalid_request_error",
            message: "Counting unsupported for this model",
          },
        });
        expect(failure.body).not.toContain(githubToken);
        expect(failure.body).not.toContain(virtualKey);
      } finally {
        await app.close();
      }
    },
  );
});

describe("Copilot Messages dashed Claude model ids", () => {
  setupTestCacheManager();
  // Copilot's catalog spells the version with a dot; its Messages surface
  // accepts the dashed spelling and answers with it, billing breakdown included.
  test.for(["claude-sonnet-5.5", "claude-sonnet-5-5"])(
    "records and prices a %s request under the catalog model",
    async (requested, { makeAgent, makeUser, makeMember }) => {
      const app = createTestApp();
      await app.register(githubCopilotProxyRoutes);
      const agent = await makeAgent({
        name: "Dashed Messages",
        agentType: "llm_proxy",
        isDefault: true,
      });
      const owner = await makeUser();
      await makeMember(owner.id, agent.organizationId, { role: "member" });
      const passthroughKey = await makePassthroughCredential({
        organizationId: agent.organizationId,
        ownerId: owner.id,
      });
      const catalogModel = await ModelModel.create({
        externalId: "github-copilot/claude-sonnet-5.5",
        provider: "github-copilot",
        modelId: "claude-sonnet-5.5",
        inputModalities: ["text"],
        outputModalities: ["text"],
      });
      await ModelModel.update(catalogModel.id, {
        customPricePerMillionInput: "3",
        customPricePerMillionOutput: "15",
      });
      stubTokenExchange();
      let upstreamModel: unknown;
      server.use(
        http.post(
          "https://api.githubcopilot.com/v1/messages",
          async ({ request }) => {
            upstreamModel = ((await request.json()) as { model?: unknown })
              .model;
            return HttpResponse.json({
              id: "msg_dashed",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-5-5",
              content: [{ type: "text", text: "hello" }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: {
                input_tokens: 12,
                output_tokens: 3,
                iterations: [
                  { type: "message", input_tokens: 12, output_tokens: 3 },
                ],
              },
            });
          },
        ),
      );
      try {
        const response = await app.inject({
          method: "POST",
          url: `/v1/github-copilot/${agent.id}/v1/messages`,
          headers: {
            "x-api-key": uniqueGithubToken(),
            "x-archestra-virtual-key": passthroughKey,
            "anthropic-version": "2023-06-01",
          },
          payload: {
            model: requested,
            max_tokens: 128,
            messages: [{ role: "user", content: "hi" }],
          },
        });
        expect(response.statusCode, response.body).toBe(200);
        // The caller's spelling reaches Copilot unchanged.
        expect(upstreamModel).toBe(requested);
        await drainBackgroundWork();
        const [log] = await db
          .select()
          .from(schema.interactionsTable)
          .where(eq(schema.interactionsTable.profileId, agent.id));
        const expectedCost = ((12 * 3 + 3 * 15) / 1_000_000).toFixed(10);
        expect(log).toMatchObject({
          type: "github-copilot:messages",
          model: "claude-sonnet-5.5",
          cost: expectedCost,
        });
        const [receipt] = await InteractionBillingModel.findMany([log.id]);
        expect(receipt.usage).toMatchObject({
          status: "complete",
          cost: expectedCost,
          components: [expect.objectContaining({ model: "claude-sonnet-5.5" })],
        });
        // No unpriced catalog entry appears for the dashed spelling.
        expect(
          await ModelModel.findByProviderAndModelId(
            "github-copilot",
            "claude-sonnet-5-5",
          ),
        ).toBeNull();
      } finally {
        await app.close();
      }
    },
  );
});

describe("Copilot Messages terminal accounting", () => {
  // The SDK cancels its reader after message_stop. Drain MSW's response tee
  // so cancellation can finish, just as for the Copilot accounting tests above.
  const drainResponse = ({ response }: { response: Response }) => {
    void response.arrayBuffer();
  };
  beforeEach(() => server.events.on("response:mocked", drainResponse));
  afterEach(() =>
    server.events.removeListener("response:mocked", drainResponse),
  );
  test.for([false, true])(
    "requires message_stop before finalizing usage (terminal present: %s)",
    async (terminalPresent, { makeAgent, makeUser, makeMember }) => {
      const app = createTestApp();
      await app.register(githubCopilotProxyRoutes);
      const agent = await makeAgent({ name: "Messages terminal" });
      const owner = await makeUser();
      await makeMember(owner.id, agent.organizationId);
      const passthroughKey = await makePassthroughCredential({
        organizationId: agent.organizationId,
        ownerId: owner.id,
      });
      const model = "claude-sonnet-4.5";
      await ModelModel.create({
        externalId: `github-copilot/${model}`,
        provider: "github-copilot",
        modelId: model,
        inputModalities: ["text"],
        outputModalities: ["text"],
      });
      stubTokenExchange();
      const events = [
        {
          type: "message_start",
          message: {
            id: "msg_terminal",
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 12, output_tokens: 0 },
          },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "hello" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 3 },
        },
        ...(terminalPresent ? [{ type: "message_stop" }] : []),
      ];
      server.use(
        http.post(
          "https://api.githubcopilot.com/v1/messages",
          () =>
            new HttpResponse(
              events
                .map(
                  (event) =>
                    `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
                )
                .join(""),
              { headers: { "content-type": "text/event-stream" } },
            ),
        ),
      );
      try {
        const result = await app.inject({
          method: "POST",
          url: `/v1/github-copilot/${agent.id}/v1/messages`,
          headers: {
            "x-api-key": uniqueGithubToken(),
            "x-archestra-virtual-key": passthroughKey,
            "anthropic-version": "2023-06-01",
          },
          payload: {
            model,
            max_tokens: 128,
            stream: true,
            messages: [{ role: "user", content: "Hello" }],
          },
        });
        expect(result.statusCode, result.body).toBe(200);
        if (terminalPresent) {
          expect(result.body).toContain("event: message_stop");
          expect(result.body).not.toContain("event: error");
        } else {
          expect(result.body).toContain(
            "Provider stream ended before final usage was confirmed",
          );
          expect(result.body).not.toContain("event: message_stop");
        }
        await drainBackgroundWork();
        const [log] = await db
          .select()
          .from(schema.interactionsTable)
          .where(eq(schema.interactionsTable.profileId, agent.id));
        expect(log).toMatchObject({
          type: "github-copilot:messages",
          inputTokens: 12,
          outputTokens: 3,
        });
        const [receipt] = await db
          .select()
          .from(schema.interactionBillingTable)
          .where(eq(schema.interactionBillingTable.interactionId, log.id));
        if (terminalPresent) {
          expect(receipt.usage.issues).not.toContain("partial_stream");
        } else {
          expect(receipt.usage.status).toBe("incomplete");
          expect(receipt.usage.issues).toContain("partial_stream");
        }
      } finally {
        await app.close();
      }
    },
  );
});

describe("Copilot native Messages with a stored GitHub App", () => {
  setupTestCacheManager();
  test("uses installation bearer for count_tokens and generation, never the stored App reference", async ({
    makeAgent,
    makeUser,
    makeMember,
    makeSecret,
  }) => {
    const app = createTestApp();
    await app.register(githubCopilotProxyRoutes);
    const agent = await makeAgent({ name: "App Messages" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const definition = await RuntimeCredentialDefinitionModel.create({
      organizationId: agent.organizationId,
      createdBy: owner.id,
      definition: {
        key: "copilot-messages-app",
        name: "Copilot Messages App",
        description: "",
        icon: null,
        kind: "github_app",
        appId: "4242",
        allowPersonal: false,
        allowOrganization: true,
      },
    });
    await RuntimeCredentialConnectionModel.upsert({
      organizationId: agent.organizationId,
      scope: "organization",
      userId: null,
      credentialId: definition.key,
      value: privateKey,
    });
    const reference = encodeGithubAppReference({
      ref: {
        organizationId: agent.organizationId,
        credentialId: definition.id,
      },
      installationId: "902400",
      organization: "example-org",
      githubUrl: "https://github.com",
    });
    const providerKey = await LlmProviderApiKeyModel.create(
      {
        organizationId: agent.organizationId,
        name: "Copilot App plan",
        scope: "personal",
        provider: "github-copilot",
        secretId: (await makeSecret({ secret: { apiKey: reference } })).id,
        userId: owner.id,
      },
      {
        apiKeyValue: reference,
        initialPermissionGrants: [
          { subject: { type: "user", id: owner.id }, actions: ["read", "use"] },
        ],
      },
    );
    const model = "claude-haiku-4.5";
    const storedModel = await ModelModel.create({
      externalId: `github-copilot/${model}`,
      provider: "github-copilot",
      modelId: model,
      inputModalities: ["text"],
      outputModalities: ["text"],
    });
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(providerKey.id, [
      storedModel.id,
    ]);
    const { value: virtualKey } = await VirtualApiKeyModel.create({
      organizationId: agent.organizationId,
      name: "App native Messages",
      authorId: owner.id,
      ...accessGrants("personal"),
      providerApiKeys: [
        { provider: "github-copilot", providerApiKeyId: providerKey.id },
      ],
    });
    let mintCalls = 0;
    let modelCalls = 0;
    server.use(
      http.post(
        "https://api.github.com/app/installations/902400/access_tokens",
        ({ request }) => {
          mintCalls++;
          expect(request.headers.get("authorization")).toMatch(/^Bearer ey/);
          return HttpResponse.json(
            {
              token: "ghs_native_messages_installation",
              expires_at: new Date(Date.now() + 3600000).toISOString(),
            },
            { status: 201 },
          );
        },
      ),
      ...[
        "https://api.githubcopilot.com/v1/messages",
        "https://api.githubcopilot.com/v1/messages/count_tokens",
      ].map((url) =>
        http.post(url, ({ request }) => {
          modelCalls++;
          expect(request.headers.get("authorization")).toBe(
            "Bearer ghs_native_messages_installation",
          );
          expect(request.headers.get("copilot-integration-id")).toBe(
            "copilot-developer-cli",
          );
          expect(request.headers.get("x-github-api-version")).toBe(
            "2026-08-01",
          );
          expect(request.headers.get("openai-intent")).toBe("messages-proxy");
          expect(request.headers.get("x-api-key")).toBeNull();
          if (request.url.endsWith("count_tokens"))
            return HttpResponse.json({ input_tokens: 11 });
          return HttpResponse.json({
            id: "msg_app",
            type: "message",
            role: "assistant",
            model,
            content: [{ type: "text", text: "OK" }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 11, output_tokens: 1 },
          });
        }),
      ),
    );
    try {
      const headers = {
        "x-api-key": virtualKey,
        "anthropic-version": "2023-06-01",
      };
      const payload = {
        model,
        messages: [{ role: "user", content: "Reply OK" }],
      };
      const count = await app.inject({
        method: "POST",
        url: `/v1/github-copilot/${agent.id}/v1/messages/count_tokens`,
        headers,
        payload,
      });
      expect(count.statusCode, count.body).toBe(200);
      expect(count.json()).toEqual({ input_tokens: 11 });
      const message = await app.inject({
        method: "POST",
        url: `/v1/github-copilot/${agent.id}/v1/messages`,
        headers,
        payload: { ...payload, max_tokens: 32 },
      });
      expect(message.statusCode, message.body).toBe(200);
      expect(message.json().content).toEqual([{ type: "text", text: "OK" }]);
      expect(modelCalls).toBe(2);
      expect(mintCalls).toBe(1);
    } finally {
      await app.close();
    }
  });
});

describe("Copilot token counting provider-bound sanitization", () => {
  test("strips gateway attestation and OpenAPPA receipts while preserving ordinary content", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const app = createTestApp();
    await app.register(githubCopilotProxyRoutes);
    const agent = await makeAgent();
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });
    const description = attestToolDescription({
      organizationId: agent.organizationId,
      gatewayId: randomUUID(),
      advertisedName: "files__read",
      kind: "t",
      description: "Read the requested file.",
    });
    const cleanPayload = {
      model: "claude-haiku-4.5",
      system: "Inspect files without changing them.",
      messages: [
        { role: "user", content: "Read example.txt" },
        {
          role: "assistant",
          content: [{ type: "text", text: "I found the file." }],
        },
        { role: "user", content: "What does it contain?" },
      ],
      tools: [
        {
          name: "files__read",
          description: "Read the requested file.",
          input_schema: {
            type: "object",
            properties: { path: { type: "string", description: "File path" } },
            required: ["path"],
          },
        },
      ],
    };
    const payload = structuredClone(cleanPayload);
    if (!description) throw new Error("Expected marked tool description");
    payload.tools[0].description = description;
    payload.messages[1].content = [
      {
        type: "text",
        text: appendSessionReceipt("I found the file.", "AAA-AAAA"),
      },
    ];
    const original = structuredClone(payload);
    let upstream: unknown;
    stubTokenExchange();
    server.use(
      http.post(
        "https://api.githubcopilot.com/v1/messages/count_tokens",
        async ({ request }) => {
          upstream = await request.json();
          return HttpResponse.json({ input_tokens: 31 });
        },
      ),
    );
    try {
      const result = await app.inject({
        method: "POST",
        url: `/v1/github-copilot/${agent.id}/v1/messages/count_tokens`,
        headers: {
          "x-api-key": uniqueGithubToken(),
          "x-archestra-virtual-key": passthroughKey,
          "anthropic-version": "2023-06-01",
        },
        payload,
      });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toEqual({ input_tokens: 31 });
      expect(upstream).toEqual(cleanPayload);
      expect(JSON.stringify(upstream)).not.toContain("gwa1");
      expect(JSON.stringify(upstream)).not.toContain("AAA-AAAA");
      expect(payload).toEqual(original);
    } finally {
      await app.close();
    }
  });
});
