import {
  context,
  ROOT_CONTEXT,
  type TracerProvider,
  trace,
} from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import {
  applyCallerTrace,
  CALLER_TRACE_HEADER,
  callerTraceHeaders,
  callerTraceLoopbackHeader,
  readCallerTraceContext,
  resumeCallerTrace,
} from "./caller-trace";
import { startActiveChatSpan } from "./chat";
import { startActiveLlmSpan } from "./llm";
import { startActiveMcpSpan } from "./mcp";
import { SessionIdGenerator, sessionTraceId } from "./session";

const exporter = new InMemorySpanExporter();
const processor = new SimpleSpanProcessor(exporter);
const provider = new NodeSDK({
  autoDetectResources: false,
  idGenerator: new SessionIdGenerator(),
  spanProcessors: [processor],
});
let original: TracerProvider;
beforeAll(() => {
  original = trace.getTracerProvider();
  trace.disable();
  context.disable();
  provider.start();
});
afterEach(() => {
  exporter.reset();
});
afterAll(async () => {
  await provider.shutdown();
  trace.disable();
  trace.setGlobalTracerProvider(original);
  context.disable();
});

const CALLER_TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const CALLER_SPAN_ID = "00f067aa0ba902b7";
const CALLER = {
  traceparent: `00-${CALLER_TRACE_ID}-${CALLER_SPAN_ID}-01`,
  tracestate: "vendor=value",
};

/**
 * One agent turn as the platform runs it: the agent span, a model call that
 * crosses to the LLM Proxy over HTTP, a tool call, and a delegated agent that
 * works under a session of its own.
 */
function runTurn(sessionId: string) {
  return startActiveChatSpan({
    sessionId,
    agentId: "agent-a",
    agentName: "Agent",
    a2a: { contextId: sessionId, taskId: "task-1" },
    callback: async () => {
      await modelCallThroughProxy(sessionId, { inProcess: true });
      await startActiveMcpSpan({
        sessionId,
        agent: { id: "agent-a", name: "Agent" },
        toolName: "server__read",
        mcpServerName: "server",
        toolArgs: { path: "/secret" },
        callback: async () => {
          await modelCallThroughProxy(`delegated-${sessionId}`, {
            inProcess: true,
          });
          return "ok";
        },
      });
    },
  });
}

/**
 * The proxy handles a model call in a request of its own, so nothing of the
 * calling context reaches it but the headers.
 */
function modelCallThroughProxy(
  sessionId: string,
  request: { inProcess: boolean; headers?: Record<string, string> },
) {
  const headers = request.headers ?? callerTraceLoopbackHeader();
  return context.with(ROOT_CONTEXT, () =>
    startActiveLlmSpan({
      sessionId,
      operationName: "chat",
      provider: "openai",
      model: "test-model",
      stream: false,
      promptMessages: [{ role: "user", content: "secret" }],
      parentContext: request.inProcess
        ? resumeCallerTrace(ROOT_CONTEXT, headers[CALLER_TRACE_HEADER])
        : ROOT_CONTEXT,
      callback: async () => {},
    }),
  );
}

test("without the mode, a turn started under a remote parent is grouped by its session", async () => {
  const remoteParent = trace.setSpanContext(ROOT_CONTEXT, {
    traceId: CALLER_TRACE_ID,
    spanId: CALLER_SPAN_ID,
    traceFlags: 1,
    isRemote: true,
  });

  await context.with(remoteParent, () => runTurn("session-default"));

  const spans = exporter.getFinishedSpans();
  expect(spans).toHaveLength(4);
  const traceIds = new Set(spans.map((s) => s.spanContext().traceId));
  expect(traceIds).toEqual(
    new Set([
      sessionTraceId("session-default"),
      sessionTraceId("delegated-session-default"),
    ]),
  );
  expect(
    spans.find((s) => s.name === "chat Agent")?.parentSpanContext,
  ).toBeUndefined();
});

test("a linked turn stays in its session's trace, and only its agent span links to the caller", async () => {
  await context.with(
    applyCallerTrace(ROOT_CONTEXT, { context: CALLER, continued: false }),
    () =>
      startActiveChatSpan({
        sessionId: "session-linked",
        agentId: "agent-a",
        agentName: "Agent",
        callback: async () => {
          await modelCallThroughProxy("session-linked", { inProcess: true });
          await startActiveChatSpan({
            sessionId: "session-linked",
            agentId: "agent-b",
            agentName: "Delegate",
            callback: async () => {},
          });
        },
      }),
  );

  const spans = exporter.getFinishedSpans();
  expect(spans).toHaveLength(3);
  expect(new Set(spans.map((s) => s.spanContext().traceId))).toEqual(
    new Set([sessionTraceId("session-linked")]),
  );
  const linked = spans.filter((s) => s.links.length > 0);
  expect(linked.map((s) => s.name)).toEqual(["chat Agent"]);
  expect(linked[0].links).toMatchObject([
    {
      context: {
        traceId: CALLER_TRACE_ID,
        spanId: CALLER_SPAN_ID,
        isRemote: true,
      },
      attributes: { "archestra.link.kind": "caller" },
    },
  ]);
});

test("a continued turn puts the agent, model, tool and delegated spans in the caller's trace and keeps their IDs searchable", async () => {
  await context.with(
    applyCallerTrace(ROOT_CONTEXT, { context: CALLER, continued: true }),
    () => runTurn("session-continued"),
  );

  const spans = exporter.getFinishedSpans();
  expect(spans).toHaveLength(4);
  for (const span of spans) {
    expect(span.spanContext().traceId).toBe(CALLER_TRACE_ID);
    expect(span.spanContext().traceState?.serialize()).toBe("vendor=value");
  }
  const agent = spans.find((s) => s.name === "chat Agent");
  const tool = spans.find((s) => s.name === "execute_tool server__read");
  const modelOf = (sessionId: string) =>
    spans.find(
      (s) =>
        s.name === "chat test-model" &&
        s.attributes["gen_ai.conversation.id"] === sessionId,
    );
  const model = modelOf("session-continued");
  const delegatedModel = modelOf("delegated-session-continued");
  // Real parents, not a flat list under the caller's span.
  expect(agent?.parentSpanContext?.spanId).toBe(CALLER_SPAN_ID);
  expect(model?.parentSpanContext?.spanId).toBe(agent?.spanContext().spanId);
  expect(tool?.parentSpanContext?.spanId).toBe(agent?.spanContext().spanId);
  expect(delegatedModel?.parentSpanContext?.spanId).toBe(
    tool?.spanContext().spanId,
  );
  expect(agent?.attributes).toMatchObject({
    "gen_ai.conversation.id": "session-continued",
    "archestra.a2a.context.id": "session-continued",
    "archestra.a2a.task.id": "task-1",
    "archestra.run.id": "task-1",
  });
});

test("a model call the proxy cannot attribute to this process is grouped by session, whatever header it carries", async () => {
  const forged = {
    [CALLER_TRACE_HEADER]: JSON.stringify({
      caller: CALLER,
      parent: { traceparent: CALLER.traceparent },
    }),
  };

  await modelCallThroughProxy("session-outside", {
    inProcess: false,
    headers: forged,
  });

  const [span] = exporter.getFinishedSpans();
  expect(span.spanContext().traceId).toBe(sessionTraceId("session-outside"));
});

test("the mode leaves no headers outside a continued turn, and names the active span inside one", async () => {
  expect(callerTraceLoopbackHeader()).toEqual({});
  expect(callerTraceHeaders()).toEqual({});

  await context.with(
    applyCallerTrace(ROOT_CONTEXT, { context: CALLER, continued: true }),
    () =>
      startActiveChatSpan({
        sessionId: "session-headers",
        agentId: "agent-a",
        agentName: "Agent",
        callback: async (span) => {
          expect(callerTraceHeaders()).toEqual({
            traceparent: `00-${CALLER_TRACE_ID}-${span.spanContext().spanId}-01`,
            tracestate: "vendor=value",
          });
        },
      }),
  );
  // A sibling turn that never selected the mode sees none of it.
  await startActiveChatSpan({
    sessionId: "session-sibling",
    agentId: "agent-a",
    agentName: "Agent",
    callback: async () => {
      expect(callerTraceHeaders()).toEqual({});
    },
  });
});

test.each([
  ["a missing header", undefined],
  ["a repeated header", [CALLER.traceparent, CALLER.traceparent]],
  ["a malformed value", "not-a-traceparent"],
  ["an all-zero trace ID", `00-${"0".repeat(32)}-${CALLER_SPAN_ID}-01`],
  ["an all-zero span ID", `00-${CALLER_TRACE_ID}-${"0".repeat(16)}-01`],
  ["the forbidden version", `ff-${CALLER_TRACE_ID}-${CALLER_SPAN_ID}-01`],
  ["uppercase hex", `00-${CALLER_TRACE_ID.toUpperCase()}-${CALLER_SPAN_ID}-01`],
  ["trailing fields on version 00", `${CALLER.traceparent}-extra`],
])("%s is not a parent to continue or link to", (_name, traceparent) => {
  expect(readCallerTraceContext({ traceparent })).toBeNull();
  for (const continued of [true, false]) {
    expect(
      applyCallerTrace(ROOT_CONTEXT, {
        context: { traceparent: String(traceparent) },
        continued,
      }),
    ).toBe(ROOT_CONTEXT);
  }
});

test("a valid parent is read with its tracestate, and a later version may carry more fields", () => {
  expect(readCallerTraceContext(CALLER)).toEqual(CALLER);
  expect(
    readCallerTraceContext({
      traceparent: `01-${CALLER_TRACE_ID}-${CALLER_SPAN_ID}-01-future`,
    }),
  ).toEqual({
    traceparent: `01-${CALLER_TRACE_ID}-${CALLER_SPAN_ID}-01-future`,
  });
});
