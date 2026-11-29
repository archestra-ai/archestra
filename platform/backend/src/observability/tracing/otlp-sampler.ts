import {
  AlwaysOffSampler,
  ParentBasedSampler,
  type Sampler,
  TraceIdRatioBasedSampler,
} from "@opentelemetry/sdk-trace-base";

/**
 * The sampler of the OTLP pipeline. Without an endpoint to export to, no span
 * is recorded for it: a recorded span costs its attributes, and for LLM and
 * MCP spans the captured content, on every request. A span that is not
 * recorded still has a trace ID, so logs stay correlated.
 */
export function otlpSampler(params: {
  exportEnabled: boolean;
  tracesSampleRate: number;
}): Sampler {
  if (!params.exportEnabled) return new AlwaysOffSampler();
  return new ParentBasedSampler({
    root: new TraceIdRatioBasedSampler(params.tracesSampleRate),
  });
}
