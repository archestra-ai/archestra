import { ROOT_CONTEXT, SpanKind, TraceFlags, trace } from "@opentelemetry/api";
import { SamplingDecision } from "@opentelemetry/sdk-trace-base";
import { describe, expect, test } from "vitest";
import { otlpSampler } from "./otlp-sampler";

const TRACE_ID = "0af7651916cd43dd8448eb211c80319c";

function decide(
  params: Parameters<typeof otlpSampler>[0],
  context = ROOT_CONTEXT,
) {
  return otlpSampler(params).shouldSample(
    context,
    TRACE_ID,
    "chat gpt-4o",
    SpanKind.INTERNAL,
    {},
    [],
  ).decision;
}

describe("otlpSampler", () => {
  test("records nothing when there is no endpoint to export to", () => {
    expect(decide({ exportEnabled: false, tracesSampleRate: 1 })).toBe(
      SamplingDecision.NOT_RECORD,
    );
  });

  test("a sampled caller does not turn recording on without an endpoint", () => {
    const sampledParent = trace.setSpanContext(ROOT_CONTEXT, {
      traceId: TRACE_ID,
      spanId: "b7ad6b7169203331",
      traceFlags: TraceFlags.SAMPLED,
      isRemote: true,
    });

    expect(
      decide({ exportEnabled: false, tracesSampleRate: 1 }, sampledParent),
    ).toBe(SamplingDecision.NOT_RECORD);
  });

  test("samples at the configured rate when an endpoint is set", () => {
    expect(decide({ exportEnabled: true, tracesSampleRate: 1 })).toBe(
      SamplingDecision.RECORD_AND_SAMPLED,
    );
    expect(decide({ exportEnabled: true, tracesSampleRate: 0 })).toBe(
      SamplingDecision.NOT_RECORD,
    );
  });
});
