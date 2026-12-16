import { vi } from "vitest";

// Content capture is read once at import, so it is switched off here.
vi.mock("@/config", async () =>
  (await import("@/test/mocks/config")).configModuleMock({
    observability: { otel: { captureContent: false } },
  }),
);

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
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  applyCallerTrace,
  CALLER_TRACE_HEADER,
  callerTraceLoopbackHeader,
  resumeCallerTrace,
} from "./caller-trace";
import { startActiveChatSpan } from "./chat";
import { startActiveLlmSpan } from "./llm";
import { startActiveMcpSpan } from "./mcp";
import { SessionIdGenerator } from "./session";

const exporter = new InMemorySpanExporter();
const provider = new NodeSDK({
  autoDetectResources: false,
  idGenerator: new SessionIdGenerator(),
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});
let original: TracerProvider;
beforeAll(() => {
  original = trace.getTracerProvider();
  trace.disable();
  context.disable();
  provider.start();
});
afterAll(async () => {
  await provider.shutdown();
  trace.disable();
  trace.setGlobalTracerProvider(original);
  context.disable();
});

test("with content capture off, a continued turn still joins the caller's trace and records no content", async () => {
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  const sessionId = "session-capture-off";

  await context.with(
    applyCallerTrace(ROOT_CONTEXT, {
      context: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
      continued: true,
    }),
    () =>
      startActiveChatSpan({
        sessionId,
        agentId: "agent-a",
        agentName: "Agent",
        callback: async () => {
          const header = callerTraceLoopbackHeader()[CALLER_TRACE_HEADER];
          // The model call reaches the proxy as a request of its own.
          await context.with(ROOT_CONTEXT, () =>
            startActiveLlmSpan({
              sessionId,
              operationName: "chat",
              provider: "openai",
              model: "test-model",
              stream: false,
              promptMessages: [{ role: "user", content: "secret" }],
              parentContext: resumeCallerTrace(ROOT_CONTEXT, header),
              callback: async () => {},
            }),
          );
          await startActiveMcpSpan({
            sessionId,
            agent: { id: "agent-a", name: "Agent" },
            toolName: "server__read",
            mcpServerName: "server",
            toolArgs: { path: "/secret" },
            callback: async () => "secret result",
          });
        },
      }),
  );

  const spans = exporter.getFinishedSpans();
  expect(spans.map((s) => s.name).sort()).toEqual([
    "chat Agent",
    "chat test-model",
    "execute_tool server__read",
  ]);
  expect(new Set(spans.map((s) => s.spanContext().traceId))).toEqual(
    new Set([traceId]),
  );
  expect(spans.flatMap((s) => s.events)).toEqual([]);
});
