import { context, type TracerProvider, trace } from "@opentelemetry/api";
import { logs } from "@opentelemetry/api-logs";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import { NodeSDK } from "@opentelemetry/sdk-node";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { startActiveChatSpan, updateActiveChatSpanAgent } from "./chat";
import { startActiveLlmSpan } from "./llm";
import { startActiveMcpSpan } from "./mcp";
import {
  type PolicyReadSource,
  traceOpenappaDispatch,
  traceOpenappaPolicyRead,
} from "./openappa";
import { SessionIdGenerator, sessionTraceId } from "./session";
import { SessionOperationLogProcessor } from "./session-logs";

const exporter = new InMemorySpanExporter();
const logExporter = new InMemoryLogRecordExporter();
const logProvider = new LoggerProvider({
  processors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
});
const processor = new SimpleSpanProcessor(exporter);
const provider = new NodeSDK({
  autoDetectResources: false,
  idGenerator: new SessionIdGenerator(),
  spanProcessors: [processor, new SessionOperationLogProcessor()],
});
let original: TracerProvider;
beforeAll(() => {
  original = trace.getTracerProvider();
  trace.disable();
  context.disable();
  provider.start();

  logs.disable();
  logs.setGlobalLoggerProvider(logProvider);
});
afterEach(() => {
  exporter.reset();
  logExporter.reset();
});
afterAll(async () => {
  await provider.shutdown();
  await logProvider.shutdown();
  trace.disable();
  trace.setGlobalTracerProvider(original);
  logs.disable();
  context.disable();
});

test("resumed turns and external inference share the session trace while nested operations keep real parents", async () => {
  const sessionId = "session-resumed";
  const run = () =>
    startActiveChatSpan({
      sessionId,
      agentId: "agent-a",
      agentName: "Test agent",
      callback: async () => {
        await startActiveLlmSpan({
          sessionId,
          operationName: "chat",
          provider: "openai",
          model: "test-model",
          stream: false,
          callback: async () => {
            await Promise.resolve();
            return traceOpenappaDispatch(sessionId, "tool_call", async () => ({
              decision: "allow_call",
            }));
          },
        });
        await startActiveMcpSpan({
          sessionId,
          agent: { id: "agent-a", name: "Test agent" },
          toolName: "test_read",
          mcpServerName: "test",
          callback: async () => "ok",
        });
      },
    });
  await run();
  await run();
  await startActiveLlmSpan({
    sessionId,
    operationName: "chat",
    provider: "openai",
    model: "external-model",
    stream: false,
    callback: async () => {},
  });
  await processor.forceFlush();
  await logProvider.forceFlush();
  const spans = exporter.getFinishedSpans();
  expect(new Set(spans.map((s) => s.spanContext().traceId))).toEqual(
    new Set([sessionTraceId(sessionId)]),
  );
  expect(new Set(spans.map((s) => s.spanContext().spanId)).size).toBe(
    spans.length,
  );
  const byId = new Map(spans.map((s) => [s.spanContext().spanId, s]));
  for (const span of spans)
    if (span.parentSpanContext)
      expect(byId.has(span.parentSpanContext.spanId)).toBe(true);
  const hooks = spans.filter((s) => s.name === "guardrails tool_call");
  expect(hooks).toHaveLength(2);
  for (const hook of hooks)
    expect(byId.get(hook.parentSpanContext?.spanId ?? "")?.name).toBe(
      "chat test-model",
    );
  const records = logExporter
    .getFinishedLogRecords()
    .filter((r) => r.attributes.event_name === "archestra.session.operation");
  expect(records).toHaveLength(spans.length);
  expect(
    records.every((r) => r.spanContext?.traceId === sessionTraceId(sessionId)),
  ).toBe(true);
});

test("parallel sessions and nested utility sessions stay isolated; sessionless calls retain normal IDs", async () => {
  await Promise.all(
    ["one", "two"].map((sessionId) =>
      startActiveChatSpan({
        sessionId,
        agentId: "test",
        agentName: "Test",
        callback: async () => {
          await Promise.resolve();
          await startActiveLlmSpan({
            sessionId: `utility-${sessionId}`,
            operationName: "chat",
            provider: "openai",
            model: "utility",
            stream: false,
            callback: async () => {},
          });
        },
      }),
    ),
  );
  const span = trace.getTracer("test").startSpan("sessionless");
  span.end();
  const spans = exporter.getFinishedSpans();
  expect(new Set(spans.map((s) => s.spanContext().traceId)).size).toBe(5);
  expect(
    spans
      .filter((s) => s.name === "chat utility")
      .every((s) => !s.parentSpanContext),
  ).toBe(true);
});

test("failed hooks preserve the error while exported spans and logs omit policy content", async () => {
  await expect(
    traceOpenappaDispatch("session-error", "tool_call", async () => {
      throw new Error("private-policy-payload");
    }),
  ).rejects.toThrow("private-policy-payload");
  await logProvider.forceFlush();
  expect(exporter.getFinishedSpans()[0].status.code).toBe(2);
  expect(
    JSON.stringify(
      exporter.getFinishedSpans().map((s) => ({
        attributes: s.attributes,
        status: s.status,
        events: s.events,
      })),
    ),
  ).not.toContain("private-policy-payload");
  expect(JSON.stringify(logExporter.getFinishedLogRecords())).not.toContain(
    "private-policy-payload",
  );
});

test("policy reads retain their request parent, entry point and retry without exporting their result", async () => {
  const sources: PolicyReadSource[] = [
    "status",
    "dispatch",
    "batch",
    "tool_results",
    "deferred_return",
    "peer",
  ];
  const result = { content: "synthetic-private-policy" };
  await trace.getTracer("test").startActiveSpan("request", async (parent) => {
    for (const source of sources) {
      expect(
        await traceOpenappaPolicyRead({
          source,
          attempt: source === "dispatch" ? 1 : 0,
          read: async () => {
            await Promise.resolve();
            const query = trace.getTracer("test").startSpan("query");
            query.end();
            return result;
          },
        }),
      ).toBe(result);
    }
    parent.end();
  });
  const spans = exporter.getFinishedSpans();
  const parent = spans.find((span) => span.name === "request");
  const reads = spans.filter((span) => span.name === "guardrails policy read");
  expect(reads).toHaveLength(sources.length);
  expect(reads.map((span) => span.attributes)).toEqual(
    sources.map((source) => ({
      "route.category": "guardrails",
      "archestra.guardrails.policy_read.source": source,
      "archestra.guardrails.policy_read.attempt": source === "dispatch" ? 1 : 0,
    })),
  );
  for (const read of reads) {
    expect(read.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId);
    expect(read.status.code).toBe(1);
    expect(
      spans.filter(
        (span) => span.parentSpanContext?.spanId === read.spanContext().spanId,
      ),
    ).toHaveLength(1);
  }
  expect(
    JSON.stringify(
      reads.map(({ attributes, status, events }) => ({
        attributes,
        status,
        events,
      })),
    ),
  ).not.toContain(result.content);
});

test("a stalled policy read stays open after its query finishes until the read settles", async () => {
  let release: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reading = traceOpenappaPolicyRead({
    source: "tool_results",
    attempt: 0,
    read: async () => {
      const query = trace.getTracer("test").startSpan("fast query");
      query.end();
      await pending;
      return "ready";
    },
  });
  expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual([
    "fast query",
  ]);
  release?.();
  await expect(reading).resolves.toBe("ready");
  const spans = exporter.getFinishedSpans();
  expect(spans.map((span) => span.name)).toEqual([
    "fast query",
    "guardrails policy read",
  ]);
  expect(spans[0].parentSpanContext?.spanId).toBe(
    spans[1].spanContext().spanId,
  );
});

test("a failed policy read preserves the error and exports no policy or error payload", async () => {
  const error = new Error("synthetic-private-error");
  await expect(
    traceOpenappaPolicyRead({
      source: "peer",
      attempt: 0,
      read: async () => {
        throw error;
      },
    }),
  ).rejects.toBe(error);
  const [span] = exporter.getFinishedSpans();
  expect(span.status.code).toBe(2);
  expect(span.attributes["error.type"]).toBe("guardrails_policy_read_error");
  expect(span.events).toEqual([]);
  expect(
    JSON.stringify({
      attributes: span.attributes,
      status: span.status,
      events: span.events,
    }),
  ).not.toContain(error.message);
});

test("updateActiveChatSpanAgent renames the active chat span, rewrites teams and labels, and records subagent failover provenance", async () => {
  await startActiveChatSpan({
    sessionId: "session-failover",
    agentId: "agent-primary",
    agentName: "Lobster Code Review Grok",
    agentType: "agent",
    labels: [
      { key: "provider", value: "xai" },
      { key: "tier", value: "primary" },
    ],
    teams: [
      {
        id: "team-primary",
        name: "Primary Team",
        labels: [{ key: "env", value: "prod" }],
      },
    ],
    callback: async () => {
      updateActiveChatSpanAgent({
        agentId: "agent-fallback-1",
        agentName: "Lobster Code Review Kimi",
        agentType: "agent",
        labels: [{ key: "provider", value: "moonshot" }],
        teams: [
          {
            id: "team-fallback",
            name: "Fallback Team",
            labels: [{ key: "region", value: "eu" }],
          },
        ],
      });
      updateActiveChatSpanAgent({
        agentId: "agent-fallback-2",
        agentName: "Lobster Code Review Copilot",
        agentType: "agent",
        labels: [{ key: "provider", value: "copilot" }],
        teams: [],
      });
    },
  });
  await logProvider.forceFlush();

  const chatSpan = exporter.getFinishedSpans()[0];
  expect(chatSpan?.name).toBe("chat Lobster Code Review Copilot");
  expect(chatSpan?.attributes).toMatchObject({
    "gen_ai.agent.id": "agent-fallback-2",
    "gen_ai.agent.name": "Lobster Code Review Copilot",
    "archestra.subagent.initial_agent_id": "agent-primary",
    "archestra.subagent.initial_agent_name": "Lobster Code Review Grok",
    "archestra.subagent.failover_count": 2,
    "archestra.agent.label.provider": "copilot",
    "archestra.agent.team.ids": [],
    "archestra.agent.team.names": [],
  });
  expect(chatSpan?.attributes["archestra.agent.label.tier"]).toBeUndefined();
  expect(
    chatSpan?.attributes["archestra.agent.team.label.env"],
  ).toBeUndefined();
  expect(
    chatSpan?.attributes["archestra.agent.team.label.region"],
  ).toBeUndefined();

  const logRecord = logExporter.getFinishedLogRecords()[0];
  expect(JSON.parse(String(logRecord?.body))).toMatchObject({
    operation: "chat Lobster Code Review Copilot",
    "gen_ai.agent.id": "agent-fallback-2",
    "gen_ai.agent.name": "Lobster Code Review Copilot",
    "archestra.subagent.initial_agent_id": "agent-primary",
    "archestra.subagent.initial_agent_name": "Lobster Code Review Grok",
    "archestra.subagent.failover_count": 2,
  });
});
