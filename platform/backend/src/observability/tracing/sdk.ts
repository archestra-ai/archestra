import { FastifyOtelInstrumentation } from "@fastify/otel";
import type { Context } from "@opentelemetry/api";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import {
  defaultResource,
  resourceFromAttributes,
} from "@opentelemetry/resources";
import { BatchLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { NodeSDK } from "@opentelemetry/sdk-node";
import {
  BatchSpanProcessor,
  NoopSpanProcessor,
  type ReadableSpan,
  type Span,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from "@opentelemetry/semantic-conventions";
import * as Sentry from "@sentry/node";
import {
  SentryPropagator,
  SentrySampler,
  SentrySpanProcessor,
} from "@sentry/opentelemetry";
import config from "@/config";
import logger from "@/logging";
import { auditLogExporter } from "@/observability/audit-log-export";
import sentryClient from "@/observability/sentry";
import { isNoiseRoute } from "@/observability/utils";
import { ATTR_ROUTE_CATEGORY } from "./attributes";
import { getHttpInstrumentationConfig } from "./http-instrumentation";
import { infrastructureSpansEnabled } from "./infrastructure-spans";
import { otlpSampler } from "./otlp-sampler";
import { PipelineSampler, PipelineSpanProcessor } from "./pipeline-sampling";
import { SessionIdGenerator } from "./session";
import { SessionOperationLogProcessor } from "./session-logs";

const {
  api: { name, version },
  observability: {
    otel: {
      traceExporter: traceExporterConfig,
      logExporter: logExporterConfig,
      verboseTracing,
      tracesSampleRate,
      exportEnabled,
    },
    sentry: { enabled: sentryEnabled, errorsOnly: sentryErrorsOnly },
  },
} = config;

/**
 * Whether Sentry receives traces. Reporting to Archestra's default project is
 * errors only, so tracing stays exactly as the deployment configured it.
 */
const sentryTracingEnabled = sentryEnabled && !sentryErrorsOnly;

/**
 * Whether to enable infrastructure auto-instrumentations (HTTP, pg, DNS, net).
 *
 * When Sentry traces (an explicitly configured DSN), auto-instrumentations are
 * always enabled so Sentry receives full traces for debugging. A
 * FilteringSpanProcessor ensures only GenAI/MCP spans reach the
 * customer-facing OTLP endpoint.
 *
 * Otherwise auto-instrumentations are only enabled if
 * ARCHESTRA_OTEL_VERBOSE_TRACING=true.
 */
const enableAutoInstrumentations = infrastructureSpansEnabled();

// Traces and logs go to the OpenTelemetry Collector at the configured
// endpoint. Without one there is nowhere to send them, so no exporter is
// built and no span is recorded for this pipeline (see `otlpSampler`).

// Create a resource with service information
const resource = defaultResource().merge(
  resourceFromAttributes({
    [ATTR_SERVICE_NAME]: name,
    [ATTR_SERVICE_VERSION]: version,
  }),
);

/**
 * A SpanProcessor that filters spans before forwarding to a delegate processor.
 * Only forwards spans that have a `route.category` attribute, which identifies
 * Archestra's GenAI/MCP spans (set in startActiveLlmSpan / startActiveMcpSpan).
 *
 * This keeps the customer-facing OTLP pipeline clean (only agent observability
 * spans) while Sentry receives the full unfiltered trace via its own processor.
 */
class AgentSpanFilterProcessor implements SpanProcessor {
  constructor(private readonly delegate: SpanProcessor) {}

  onStart(span: Span, parentContext: Context): void {
    this.delegate.onStart(span, parentContext);
  }

  onEnd(span: ReadableSpan): void {
    if (span.attributes[ATTR_ROUTE_CATEGORY]) {
      this.delegate.onEnd(span);
    }
  }

  shutdown(): Promise<void> {
    return this.delegate.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.delegate.forceFlush();
  }
}

// Create span processors array
const spanProcessors: SpanProcessor[] = [];

if (exportEnabled) {
  // Build the OTLP span processor — filtered when Sentry is enabled
  const otlpBatchProcessor = new BatchSpanProcessor(
    new OTLPTraceExporter(traceExporterConfig),
  );
  const otlpProcessor: SpanProcessor =
    sentryTracingEnabled && !verboseTracing
      ? new AgentSpanFilterProcessor(otlpBatchProcessor)
      : otlpBatchProcessor;
  spanProcessors.push(
    new PipelineSpanProcessor(otlpProcessor, "otlp"),
    // Its records leave through the log exporter below.
    new PipelineSpanProcessor(new SessionOperationLogProcessor(), "otlp"),
  );
}

// Add Sentry span processor if Sentry traces (receives ALL spans, unfiltered)
if (sentryTracingEnabled) {
  spanProcessors.push(
    new PipelineSpanProcessor(new SentrySpanProcessor(), "diagnostics"),
  );
}

// Initialize the OpenTelemetry SDK with auto-instrumentations
const sdk = new NodeSDK({
  resource,
  idGenerator: new SessionIdGenerator(),
  /**
   * IMPORTANT: We DON'T set `traceExporter` here because we're using custom `spanProcessors`.
   *
   * When you provide `traceExporter` to NodeSDK, it automatically wraps it in a
   * BatchSpanProcessor internally. However, when you also provide `spanProcessors`,
   * NodeSDK will ignore the `traceExporter` and only use the processors in `spanProcessors`.
   *
   * Since we need to send traces to BOTH Sentry and our OTLP endpoint, we manually
   * create our span processors array below:
   * 1. BatchSpanProcessor with OTLPTraceExporter - sends traces to our telemetry backend
   *    (wrapped in AgentSpanFilterProcessor when Sentry is enabled, so customers only
   *    see GenAI/MCP spans)
   * 2. SentrySpanProcessor (when enabled) - sends ALL traces to Sentry for internal debugging
   *
   * This ensures traces are sent to both destinations simultaneously.
   */
  instrumentations: [
    /**
     * Fastify instrumentation creates HTTP server spans for every route.
     * When Sentry is enabled, it instruments Fastify automatically so we skip this.
     * https://docs.sentry.io/platforms/javascript/guides/fastify/migration/v7-to-v8/v8-opentelemetry/
     */
    ...(!sentryTracingEnabled && enableAutoInstrumentations
      ? [
          new FastifyOtelInstrumentation({
            registerOnInitialization: true,
            ignorePaths: (opts) => {
              return isNoiseRoute(opts.url);
            },
          }),
        ]
      : []),
    getNodeAutoInstrumentations({
      "@opentelemetry/instrumentation-http": getHttpInstrumentationConfig({
        enabled: enableAutoInstrumentations,
        errorTrackingEnabled: sentryTracingEnabled,
      }),
      "@opentelemetry/instrumentation-undici": {
        enabled: enableAutoInstrumentations,
      },
      "@opentelemetry/instrumentation-pg": {
        enabled: enableAutoInstrumentations,
      },
      "@opentelemetry/instrumentation-dns": {
        enabled: enableAutoInstrumentations,
      },
      "@opentelemetry/instrumentation-net": {
        enabled: enableAutoInstrumentations,
      },
      "@opentelemetry/instrumentation-fs": {
        enabled: false, // File system operations are always noise
      },
      "@opentelemetry/instrumentation-pino": {
        enabled: false, // We handle log-trace correlation and OTEL log sending manually in logging.ts
      },
    }),
  ],
  /**
   * If Sentry is configured, add Sentry components for proper integration.
   * The context manager also keeps error-only reporting's per-request scopes
   * apart.
   */
  contextManager: sentryEnabled ? new Sentry.SentryContextManager() : undefined,
  sampler:
    sentryTracingEnabled && sentryClient
      ? new PipelineSampler(
          otlpSampler({ exportEnabled, tracesSampleRate }),
          new SentrySampler(sentryClient),
          verboseTracing,
        )
      : otlpSampler({ exportEnabled, tracesSampleRate }),
  textMapPropagator: sentryTracingEnabled ? new SentryPropagator() : undefined,
  // Use multiple span processors to send traces to both Sentry and OTLP endpoints.
  // Never an empty list: without a processor the SDK registers no tracer
  // provider, and spans would have no trace ID to correlate logs with.
  spanProcessors:
    spanProcessors.length > 0 ? spanProcessors : [new NoopSpanProcessor()],
  // Without an endpoint the SDK would still build its default OTLP metric
  // exporter from the OTEL_* environment variables; an empty list stops it.
  ...(exportEnabled ? {} : { metricReaders: [] }),
  // Export pino logs (with trace context) to the OTLP endpoint. An empty
  // list, not an absent one: the SDK would otherwise build an exporter from
  // the OTEL_* environment variables.
  logRecordProcessors: exportEnabled
    ? [
        new BatchLogRecordProcessor({
          exporter: new OTLPLogExporter(logExporterConfig),
        }),
      ]
    : [],
});

// Start the SDK
sdk.start();

// Log telemetry configuration details
logger.debug(
  {
    sentryEnabled,
    sentryTracingEnabled,
    tracesSampleRate: sentryTracingEnabled
      ? "managed by Sentry"
      : tracesSampleRate,
    verboseTracing,
    enableAutoInstrumentations,
    otlpExportEnabled: exportEnabled,
    otlpFiltering: sentryTracingEnabled && !verboseTracing,
    otlpTraceEndpoint: exportEnabled ? traceExporterConfig.url : null,
    otlpLogEndpoint: exportEnabled ? logExporterConfig.url : null,
    spanProcessorCount: spanProcessors.length,
    processors: spanProcessors.map((p) => p.constructor.name),
  },
  "OpenTelemetry SDK initialized with trace and log pipelines",
);

// Audit records share this pipeline unless they have an endpoint of their own.
if (
  config.auditLog.otelEnabled &&
  !config.auditLog.otelExporter &&
  !exportEnabled
) {
  logger.warn(
    "ARCHESTRA_AUDIT_LOG_OTEL_ENABLED is set but no OTLP endpoint is configured, so audit records are not exported. Set ARCHESTRA_OTEL_EXPORTER_OTLP_ENDPOINT or ARCHESTRA_AUDIT_LOG_OTEL_ENDPOINT.",
  );
}

// Validate Sentry + OpenTelemetry integration if Sentry traces
if (sentryTracingEnabled && sentryClient) {
  try {
    Sentry.validateOpenTelemetrySetup();
    logger.info("Sentry + OpenTelemetry integration validated successfully");
  } catch (error) {
    logger.warn({ error }, "Sentry + OpenTelemetry validation warning");
  }
}

// The server owns signals and flushes telemetry after requests and audit writes.
export async function shutdownTelemetry(): Promise<void> {
  await Promise.all([sdk.shutdown(), auditLogExporter.shutdown()]);
}
