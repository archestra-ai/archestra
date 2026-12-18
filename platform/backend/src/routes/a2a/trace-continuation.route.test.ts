import { randomBytes } from "node:crypto";
import {
  OAUTH_CLIENT_REFERENCE_PREFIX,
  SESSION_ID_HEADER,
} from "@archestra/shared";
import {
  context,
  ROOT_CONTEXT,
  type TracerProvider,
  trace,
} from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { MockLanguageModelV3 } from "ai/test";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";
import { internalCallHeader } from "@/clients/internal-call";
import * as llmClient from "@/clients/llm-client";
import mcpClient from "@/clients/mcp-client";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import {
  A2ATaskModel,
  ManagedOauthClientModel,
  ModelModel,
  OAuthAccessTokenModel,
  VirtualApiKeyModel,
} from "@/models";
import { getActiveSessionId } from "@/observability/request-context";
import {
  CALLER_TRACE_HEADER,
  callerTraceLoopbackHeader,
} from "@/observability/tracing/caller-trace";
import {
  SessionIdGenerator,
  sessionTraceId,
} from "@/observability/tracing/session";
import mcpGatewayRoutes from "@/routes/mcp-gateway";
import {
  ollamaAdapterFactory,
  openaiAdapterFactory,
} from "@/routes/proxy/adapters";
import { virtualKeyRateLimiter } from "@/routes/proxy/llm-proxy-auth";
import ollamaProxyRoutes from "@/routes/proxy/routes/ollama";
import openAiProxyRoutes from "@/routes/proxy/routes/openai";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  type TestFixtures,
  test,
} from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { createOpenAiTestClient } from "@/test/llm-provider-stubs";
import { useMswServer } from "@/test/msw";
import { drainBackgroundWork } from "@/utils/background-work";
import a2aV1Routes from "./v1";
import a2aV2Routes from "./v2";

/**
 * Trace parentage of A2A runs, end to end: real routes, the real executor and
 * tool client, and a real MCP server at the network boundary. Only the model
 * provider is faked. Each model step still crosses to the LLM Proxy as a
 * request of its own, as it does in production, so the hop between the two is
 * part of what is tested.
 */

const TOOL_SERVER_URL = "https://synthetic-tools.example.com/mcp";

const exporter = new InMemorySpanExporter();
const tracing = new NodeSDK({
  autoDetectResources: false,
  idGenerator: new SessionIdGenerator(),
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});
let originalTracerProvider: TracerProvider;

type Fixtures = Pick<
  TestFixtures,
  | "makeOrganization"
  | "makeUser"
  | "makeMember"
  | "makeAgent"
  | "makeInternalAgent"
  | "makeInternalMcpCatalog"
  | "makeMcpServer"
  | "makeTool"
  | "makeAgentTool"
  | "makeLlmProviderApiKey"
  | "makeSecret"
>;

describe("A2A caller trace continuation", () => {
  const toolServer = useMswServer();
  setupTestCacheManager();
  let app: FastifyInstanceWithZod;
  /** What the MCP server saw of each tool call. */
  let toolCalls: { caller: unknown; traceparent: string | null }[];
  let scenario: Arranged;

  beforeAll(() => {
    originalTracerProvider = trace.getTracerProvider();
    trace.disable();
    context.disable();
    tracing.start();
  });
  afterAll(async () => {
    await tracing.shutdown();
    trace.disable();
    trace.setGlobalTracerProvider(originalTracerProvider);
    context.disable();
  });

  beforeEach(
    async ({
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeInternalAgent,
      makeInternalMcpCatalog,
      makeMcpServer,
      makeTool,
      makeAgentTool,
      makeLlmProviderApiKey,
      makeSecret,
    }) => {
      exporter.reset();
      toolCalls = [];
      toolServer.use(
        http.post(TOOL_SERVER_URL, async ({ request }) => {
          const body = (await request.json()) as {
            id?: number;
            method: string;
            params?: { arguments?: { caller?: unknown } };
          };
          if (body.id === undefined) {
            return new HttpResponse(null, { status: 202 });
          }
          let result: unknown = {};
          if (body.method === "initialize") {
            result = {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "synthetic", version: "1" },
            };
          } else if (body.method === "tools/call") {
            toolCalls.push({
              caller: body.params?.arguments?.caller,
              traceparent: request.headers.get("traceparent"),
            });
            result = { content: [{ type: "text", text: "tool OK" }] };
          }
          return HttpResponse.json({ jsonrpc: "2.0", id: body.id, result });
        }),
        http.get(
          TOOL_SERVER_URL,
          () => new HttpResponse(null, { status: 405 }),
        ),
        http.delete(
          TOOL_SERVER_URL,
          () => new HttpResponse(null, { status: 200 }),
        ),
      );

      vi.spyOn(ollamaAdapterFactory, "createClient").mockImplementation(
        () => createOpenAiTestClient({ nonStreamingToolCalls: [] }) as never,
      );
      vi.spyOn(openaiAdapterFactory, "createClient").mockImplementation(
        () => createOpenAiTestClient({ nonStreamingToolCalls: [] }) as never,
      );
      vi.spyOn(virtualKeyRateLimiter, "check").mockResolvedValue(undefined);
      vi.spyOn(virtualKeyRateLimiter, "recordFailure").mockResolvedValue(
        undefined,
      );

      app = createFastifyInstance();
      await app.register(a2aV1Routes);
      await app.register(a2aV2Routes);
      await app.register(mcpGatewayRoutes);
      await app.register(ollamaProxyRoutes);
      await app.register(openAiProxyRoutes);

      scenario = await arrange({
        makeOrganization,
        makeUser,
        makeMember,
        makeAgent,
        makeInternalAgent,
        makeInternalMcpCatalog,
        makeMcpServer,
        makeTool,
        makeAgentTool,
        makeLlmProviderApiKey,
        makeSecret,
      });
    },
  );

  afterEach(async () => {
    await drainBackgroundWork();
    await mcpClient.disconnectAll();
    await app.close();
    vi.restoreAllMocks();
  });

  /**
   * One internal agent with one remote MCP tool, an MCP gateway exposing the
   * same tool, an LLM proxy, and two applications allowed to call them: one
   * that continues its caller's trace and one left at the default.
   */
  async function arrange(fixtures: Fixtures) {
    const org = await fixtures.makeOrganization();
    const user = await fixtures.makeUser();
    await fixtures.makeMember(user.id, org.id, { role: "admin" });
    const agent = await fixtures.makeInternalAgent({
      organizationId: org.id,
      toolExposureMode: "full",
    });
    const gateway = await fixtures.makeAgent({
      organizationId: org.id,
      agentType: "mcp_gateway",
      toolExposureMode: "full",
      accessAllTools: false,
    });
    const llmProxy = await fixtures.makeAgent({
      organizationId: org.id,
      agentType: "llm_proxy",
    });
    const catalog = await fixtures.makeInternalMcpCatalog({
      organizationId: org.id,
      serverType: "remote",
      serverUrl: TOOL_SERVER_URL,
    });
    const installation = await fixtures.makeMcpServer({
      catalogId: catalog.id,
      serverType: "remote",
      scope: "org",
    });
    const tool = await fixtures.makeTool({
      catalogId: catalog.id,
      name: "synthetic__echo",
      rawName: "echo",
      parameters: {
        type: "object",
        properties: { caller: { type: "string" } },
      },
    });
    await fixtures.makeAgentTool(agent.id, tool.id, {
      mcpServerId: installation.id,
    });
    await fixtures.makeAgentTool(gateway.id, tool.id, {
      mcpServerId: installation.id,
    });

    // The model reaches the LLM Proxy from this process, as the real client
    // does: in a request that shares nothing with the calling context but its
    // headers.
    const modelStepThroughProxy = async () => {
      const headers = {
        "content-type": "application/json",
        ...internalCallHeader(),
        ...callerTraceLoopbackHeader(),
        [SESSION_ID_HEADER]: getActiveSessionId() ?? "",
      };
      const response = await context.with(ROOT_CONTEXT, () =>
        app.inject({
          method: "POST",
          url: `/v1/ollama/${agent.id}/chat/completions`,
          remoteAddress: "127.0.0.1",
          headers,
          payload: {
            model: "llama3",
            messages: [{ role: "user", content: "Hello" }],
            stream: false,
          },
        }),
      );
      expect(response.statusCode, response.body).toBe(200);
    };
    const usage = {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    };
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: "text", text: "<summary>Summary</summary>" }],
        finishReason: { unified: "stop", raw: undefined },
        usage,
        warnings: [],
      }),
      doStream: async ({ prompt }) => {
        await modelStepThroughProxy();
        const turn = prompt.filter((message) => message.role !== "system");
        const answered = turn.at(-1)?.role === "tool";
        const caller = JSON.stringify(turn).includes("caller A") ? "A" : "B";
        const chunks = answered
          ? ([
              { type: "text-start", id: "text" },
              { type: "text-delta", id: "text", delta: "tool OK" },
              { type: "text-end", id: "text" },
            ] as const)
          : ([
              {
                type: "tool-call",
                toolCallId: `echo-${crypto.randomUUID()}`,
                toolName: tool.name,
                input: JSON.stringify({ caller }),
              },
            ] as const);
        return {
          stream: new ReadableStream({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(chunk);
              controller.enqueue({
                type: "finish",
                finishReason: {
                  unified: answered ? "stop" : "tool-calls",
                  raw: undefined,
                },
                usage,
              });
              controller.close();
            },
          }),
        };
      },
    });
    vi.spyOn(llmClient, "createLLMModelForAgent").mockResolvedValue({
      model,
      provider: "openai",
      apiKeySource: "org",
      anthropicNativeEndpoint: false,
    });

    const application = async (
      name: string,
      a2aTraceMode: "session" | "caller",
    ) => {
      const { oauthClient } = await ManagedOauthClientModel.create({
        organizationId: org.id,
        authorId: user.id,
        name,
        grantType: "client_credentials",
        scopes: ["a2a", "mcp"],
        allowedGatewayIds: [agent.id, gateway.id],
        a2aTraceMode,
      });
      const bearer = crypto.randomUUID();
      await OAuthAccessTokenModel.createClientCredentialsToken({
        tokenHash: OAuthAccessTokenModel.hashTokenForLookup(bearer),
        clientId: oauthClient.clientId,
        expiresAt: new Date(Date.now() + 60_000),
        scopes: ["a2a", "mcp"],
        referenceId: `${OAUTH_CLIENT_REFERENCE_PREFIX}${oauthClient.id}`,
      });
      return { oauthClient, bearer };
    };
    const optedIn = await application("Opted-in application", "caller");
    const standard = await application("Default application", "session");

    // The default application's own credential for the LLM Proxy.
    await ModelModel.upsert({
      externalId: "openai/gpt-4o-mini",
      provider: "openai",
      modelId: "gpt-4o-mini",
      inputModalities: null,
      outputModalities: null,
      customPricePerMillionInput: "0.15",
      customPricePerMillionOutput: "0.60",
      lastSyncedAt: new Date(),
    });
    const providerKey = await fixtures.makeLlmProviderApiKey(
      org.id,
      (await fixtures.makeSecret({ secret: { apiKey: "sk-synthetic" } })).id,
      { provider: "openai" },
    );
    const { value: virtualKey } = await VirtualApiKeyModel.create({
      organizationId: org.id,
      name: "Default application LLM key",
      providerApiKeys: [
        { provider: "openai", providerApiKeyId: providerKey.id },
      ],
    });

    return { agent, gateway, llmProxy, tool, optedIn, standard, virtualKey };
  }

  type Arranged = Awaited<ReturnType<typeof arrange>>;

  /** A caller's own trace context, as its tracing SDK would send it. */
  function callerSpan() {
    const traceId = randomBytes(16).toString("hex");
    const spanId = randomBytes(8).toString("hex");
    return { traceId, spanId, traceparent: `00-${traceId}-${spanId}-01` };
  }

  function sendMessage(params: {
    agentId: string;
    bearer: string;
    text: string;
    traceparent?: string;
    contextId?: string;
    returnImmediately?: boolean;
    messageId?: string;
  }) {
    // Each HTTP request starts from an empty context, as on a real socket.
    return context.with(ROOT_CONTEXT, () =>
      app.inject({
        method: "POST",
        url: `/v2/a2a/${params.agentId}`,
        headers: {
          authorization: `Bearer ${params.bearer}`,
          ...(params.traceparent ? { traceparent: params.traceparent } : {}),
        },
        payload: {
          jsonrpc: "2.0",
          id: 1,
          method: "SendMessage",
          params: {
            message: {
              messageId: params.messageId ?? crypto.randomUUID(),
              role: "ROLE_USER",
              parts: [{ text: params.text }],
              ...(params.contextId ? { contextId: params.contextId } : {}),
            },
            ...(params.returnImmediately
              ? { configuration: { returnImmediately: true } }
              : {}),
          },
        },
      }),
    );
  }

  async function waitForTask(params: {
    agentId: string;
    bearer: string;
    taskId: string;
  }) {
    for (let attempt = 0; attempt < 400; attempt++) {
      const response = await context.with(ROOT_CONTEXT, () =>
        app.inject({
          method: "POST",
          url: `/v2/a2a/${params.agentId}`,
          headers: { authorization: `Bearer ${params.bearer}` },
          payload: {
            jsonrpc: "2.0",
            id: 2,
            method: "GetTask",
            params: { id: params.taskId },
          },
        }),
      );
      const state = response.json().result?.status?.state;
      if (state === "TASK_STATE_COMPLETED") return;
      if (state !== "TASK_STATE_SUBMITTED" && state !== "TASK_STATE_WORKING") {
        throw new Error(`Task settled as ${state}: ${response.body}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("Task did not complete");
  }

  /** The spans one agent turn produces, by name. */
  function turnSpans(spans: ReadableSpan[], agentName: string) {
    return {
      agent: spans.filter((s) => s.name === `chat ${agentName}`),
      model: spans.filter((s) => s.name === "chat llama3"),
      tool: spans.filter((s) => s.name === "execute_tool synthetic__echo"),
    };
  }

  /** The caller spans a span links back to. */
  function callerLinks(span: ReadableSpan) {
    return span.links.map((link) => ({
      traceId: link.context.traceId,
      spanId: link.context.spanId,
      kind: link.attributes?.["archestra.link.kind"],
    }));
  }

  /** The spans that carry any link, by span ID. */
  function linkedSpanIds() {
    return exporter
      .getFinishedSpans()
      .filter((s) => s.links.length > 0)
      .map((s) => s.spanContext().spanId);
  }

  function inTrace(traceId: string) {
    return exporter
      .getFinishedSpans()
      .filter((s) => s.spanContext().traceId === traceId);
  }

  /** A whole turn in one trace: the agent span, two model steps, one tool call. */
  function expectTurnIn(traceId: string, contextId: string) {
    const spans = inTrace(traceId);
    const turn = turnSpans(spans, scenario.agent.name);
    expect(
      {
        agent: turn.agent.length,
        model: turn.model.length,
        tool: turn.tool.length,
      },
      `spans of trace ${traceId}: ${spans.map((s) => s.name).join(", ")}`,
    ).toEqual({ agent: 1, model: 2, tool: 1 });
    for (const span of [...turn.agent, ...turn.model, ...turn.tool]) {
      expect(span.attributes["gen_ai.conversation.id"]).toBe(contextId);
    }
    expect(turn.agent[0].attributes["archestra.a2a.context.id"]).toBe(
      contextId,
    );
    return { agent: turn.agent[0], model: turn.model, tool: turn.tool[0] };
  }

  test("concurrent callers of one agent and tool: the opted-in application joins its trace, the default one keeps session grouping with a link to its own span, and neither leaks into the other", async () => {
    const { agent, gateway, llmProxy, tool, optedIn, standard } = scenario;
    const fromA = callerSpan();
    const fromB = callerSpan();

    const [replyA, replyB, gatewayReply, proxyReply] = await Promise.all([
      sendMessage({
        agentId: agent.id,
        bearer: optedIn.bearer,
        text: "Call echo for caller A",
        traceparent: fromA.traceparent,
      }),
      // The default application sends a trace context too; it is not honored.
      sendMessage({
        agentId: agent.id,
        bearer: standard.bearer,
        text: "Call echo for caller B",
        traceparent: fromB.traceparent,
      }),
      // The default application's standalone MCP Gateway call to the same tool.
      context.with(ROOT_CONTEXT, async () => {
        const headers = {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${standard.bearer}`,
          traceparent: fromB.traceparent,
        };
        const initialized = await app.inject({
          method: "POST",
          url: `/v1/mcp/${gateway.id}`,
          headers,
          payload: {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: { name: "default-application", version: "1" },
            },
          },
        });
        expect(initialized.statusCode, initialized.body).toBe(200);
        return app.inject({
          method: "POST",
          url: `/v1/mcp/${gateway.id}`,
          headers,
          payload: {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: tool.name, arguments: { caller: "B-gateway" } },
          },
        });
      }),
      // Its standalone LLM Proxy call, which also tries to select the mode
      // with the header only this process may send.
      context.with(ROOT_CONTEXT, () =>
        app.inject({
          method: "POST",
          url: `/v1/openai/${llmProxy.id}/chat/completions`,
          remoteAddress: "203.0.113.5",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${scenario.virtualKey}`,
            traceparent: fromB.traceparent,
            [SESSION_ID_HEADER]: "default-application-session",
            [CALLER_TRACE_HEADER]: JSON.stringify({
              caller: { traceparent: fromA.traceparent },
              parent: { traceparent: fromA.traceparent },
            }),
          },
          payload: {
            model: "gpt-4o-mini",
            messages: [{ role: "user", content: "hello" }],
            stream: false,
          },
        }),
      ),
    ]);

    expect(replyA.json().error, replyA.body).toBeUndefined();
    expect(replyB.json().error, replyB.body).toBeUndefined();
    expect(gatewayReply.statusCode, gatewayReply.body).toBe(200);
    expect(gatewayReply.json().result?.isError, gatewayReply.body).toBeFalsy();
    expect(proxyReply.statusCode, proxyReply.body).toBe(200);
    const contextA = replyA.json().result.message.contextId;
    const contextB = replyB.json().result.message.contextId;

    // A: every span of the turn is in the trace A supplied, under real parents.
    const turnA = expectTurnIn(fromA.traceId, contextA);
    expect(inTrace(fromA.traceId)).toHaveLength(4);
    expect(turnA.agent.parentSpanContext?.spanId).toBe(fromA.spanId);
    for (const span of [...turnA.model, turnA.tool]) {
      expect(span.parentSpanContext?.spanId).toBe(
        turnA.agent.spanContext().spanId,
      );
    }
    expect(inTrace(sessionTraceId(contextA))).toEqual([]);

    // B: grouped by session exactly as before, with a link back to the span
    // it sent. Only B's agent span carries a link, and only to B's span: A's
    // turn is continued instead, and B's standalone calls are not linked.
    const turnB = expectTurnIn(sessionTraceId(contextB), contextB);
    expect(turnB.agent.parentSpanContext).toBeUndefined();
    expect(inTrace(fromB.traceId)).toEqual([]);
    expect(callerLinks(turnB.agent)).toEqual([
      { traceId: fromB.traceId, spanId: fromB.spanId, kind: "caller" },
    ]);
    expect(linkedSpanIds()).toEqual([turnB.agent.spanContext().spanId]);

    // B's standalone calls: session grouping for the proxy call, a trace of
    // its own for the gateway call.
    const standaloneModel = exporter
      .getFinishedSpans()
      .filter(
        (s) =>
          s.attributes["gen_ai.conversation.id"] ===
          "default-application-session",
      );
    expect(standaloneModel).toHaveLength(1);
    expect(standaloneModel[0].spanContext().traceId).toBe(
      sessionTraceId("default-application-session"),
    );
    const toolSpans = exporter
      .getFinishedSpans()
      .filter((s) => s.name === "execute_tool synthetic__echo");
    expect(toolSpans).toHaveLength(3);
    const gatewayToolSpan = toolSpans.find(
      (s) => s !== turnA.tool && s !== turnB.tool,
    );
    expect([
      fromA.traceId,
      fromB.traceId,
      sessionTraceId(contextA),
      sessionTraceId(contextB),
    ]).not.toContain(gatewayToolSpan?.spanContext().traceId);

    // The MCP server is handed A's tool span and nothing for anyone else.
    expect(
      [...toolCalls].sort((a, b) =>
        String(a.caller).localeCompare(String(b.caller)),
      ),
    ).toEqual([
      {
        caller: "A",
        traceparent: `00-${fromA.traceId}-${turnA.tool.spanContext().spanId}-01`,
      },
      { caller: "B", traceparent: null },
      { caller: "B-gateway", traceparent: null },
    ]);
  });

  test("a detached task and later turns each join the trace of the request that started them, and the task keeps its caller's context", async () => {
    const { agent, optedIn, standard } = scenario;
    const detached = callerSpan();
    const detachedB = callerSpan();

    const submissionB = crypto.randomUUID();
    const [handleA, handleB] = await Promise.all([
      sendMessage({
        agentId: agent.id,
        bearer: optedIn.bearer,
        text: "Call echo for caller A",
        traceparent: detached.traceparent,
        returnImmediately: true,
      }),
      sendMessage({
        agentId: agent.id,
        bearer: standard.bearer,
        text: "Call echo for caller B",
        traceparent: detachedB.traceparent,
        returnImmediately: true,
        messageId: submissionB,
      }),
    ]);
    const taskA = handleA.json().result.task;
    const taskB = handleB.json().result.task;

    // A retried submission is answered with the original task and leaves the
    // original request's trace context in place.
    const retryB = await sendMessage({
      agentId: agent.id,
      bearer: standard.bearer,
      text: "Call echo for caller B",
      traceparent: callerSpan().traceparent,
      returnImmediately: true,
      messageId: submissionB,
    });
    expect(retryB.json().result?.task?.id, retryB.body).toBe(taskB.id);
    await Promise.all([
      waitForTask({
        agentId: agent.id,
        bearer: optedIn.bearer,
        taskId: taskA.id,
      }),
      waitForTask({
        agentId: agent.id,
        bearer: standard.bearer,
        taskId: taskB.id,
      }),
    ]);

    // The run outlived its request and still joined the caller's trace.
    const background = expectTurnIn(detached.traceId, taskA.contextId);
    expect(background.agent.parentSpanContext?.spanId).toBe(detached.spanId);
    expect(background.agent.attributes).toMatchObject({
      "archestra.a2a.task.id": taskA.id,
      "archestra.run.id": taskA.id,
    });
    // The default application's detached run keeps its session trace and its
    // link; both tasks keep the context of the request that started them.
    const backgroundB = expectTurnIn(
      sessionTraceId(taskB.contextId),
      taskB.contextId,
    );
    expect(callerLinks(backgroundB.agent)).toEqual([
      { traceId: detachedB.traceId, spanId: detachedB.spanId, kind: "caller" },
    ]);
    expect(callerLinks(background.agent)).toEqual([]);
    expect((await A2ATaskModel.findById(taskA.id))?.traceContext).toEqual({
      traceparent: detached.traceparent,
    });
    expect((await A2ATaskModel.findById(taskB.id))?.traceContext).toEqual({
      traceparent: detachedB.traceparent,
    });

    // A later turn of the same conversation joins the trace of its own request.
    const later = callerSpan();
    const second = await sendMessage({
      agentId: agent.id,
      bearer: optedIn.bearer,
      text: "Call echo for caller A again",
      traceparent: later.traceparent,
      contextId: taskA.contextId,
    });
    expect(second.json().error, second.body).toBeUndefined();
    expectTurnIn(later.traceId, taskA.contextId);
    expect(inTrace(sessionTraceId(taskA.contextId))).toEqual([]);

    // Without a usable parent either application is grouped by session, and
    // nothing is linked.
    for (const traceparent of [undefined, "00-not-a-trace-context-01"]) {
      for (const [bearer, contextId] of [
        [optedIn.bearer, taskA.contextId],
        [standard.bearer, taskB.contextId],
      ]) {
        exporter.reset();
        const fallback = await sendMessage({
          agentId: agent.id,
          bearer,
          text: "Call echo for caller A once more",
          traceparent,
          contextId,
        });
        expect(fallback.json().error, fallback.body).toBeUndefined();
        expectTurnIn(sessionTraceId(contextId), contextId);
        expect(linkedSpanIds()).toEqual([]);
      }
    }
  });

  test("the v1 endpoint continues the caller's trace for the opted-in application and links it for the other", async () => {
    const { agent, optedIn, standard } = scenario;
    const send = (bearer: string, traceparent: string) =>
      context.with(ROOT_CONTEXT, () =>
        app.inject({
          method: "POST",
          url: `/v1/a2a/${agent.id}`,
          headers: {
            authorization: `Bearer ${bearer}`,
            traceparent,
            [SESSION_ID_HEADER]: `v1-${bearer}`,
          },
          payload: {
            jsonrpc: "2.0",
            id: 1,
            method: "message/send",
            params: {
              message: {
                parts: [{ kind: "text", text: "Call echo for caller A" }],
              },
            },
          },
        }),
      );
    const fromA = callerSpan();
    const fromB = callerSpan();

    const [replyA, replyB] = await Promise.all([
      send(optedIn.bearer, fromA.traceparent),
      send(standard.bearer, fromB.traceparent),
    ]);

    expect(replyA.json().error, replyA.body).toBeUndefined();
    expect(replyB.json().error, replyB.body).toBeUndefined();
    const agentSpans = exporter
      .getFinishedSpans()
      .filter((s) => s.name === `chat ${agent.name}`);
    expect(agentSpans.map((s) => s.spanContext().traceId).sort()).toEqual(
      [fromA.traceId, sessionTraceId(`v1-${standard.bearer}`)].sort(),
    );
    expect(inTrace(fromA.traceId)).toHaveLength(4);
    expect(inTrace(fromB.traceId)).toEqual([]);
    const agentB = agentSpans.find(
      (s) => s.spanContext().traceId !== fromA.traceId,
    );
    expect(agentB && callerLinks(agentB)).toEqual([
      { traceId: fromB.traceId, spanId: fromB.spanId, kind: "caller" },
    ]);
    expect(linkedSpanIds()).toEqual([agentB?.spanContext().spanId]);
  });
});
