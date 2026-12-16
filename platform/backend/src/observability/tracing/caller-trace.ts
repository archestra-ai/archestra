import {
  type Context,
  context,
  createContextKey,
  createTraceState,
  type Link,
  type SpanContext,
  trace,
} from "@opentelemetry/api";
import { ATTR_ARCHESTRA_LINK_KIND } from "./attributes";

/**
 * W3C trace context a caller supplied and its credential is allowed to have
 * continued. While it is in the active context, spans join the caller's trace
 * instead of the session's (see `sessionContext`).
 */
export type CallerTraceContext = {
  traceparent: string;
  tracestate?: string;
};

/**
 * How a run treats the trace context its request supplied: `continued` puts
 * its spans in the caller's trace; otherwise they stay in the session's trace
 * and the run's span links back to the caller's.
 */
export type CallerTrace = {
  context: CallerTraceContext;
  continued: boolean;
};

/**
 * Carries the mode across the hop from a model call to the LLM Proxy in the
 * same process: the caller's trace context and the span that made the call.
 * The proxy reads it only beside the in-process proof, so a request from
 * outside cannot select the mode with it. It does not rely on the installed
 * propagator, which may not write `traceparent` at all.
 */
export const CALLER_TRACE_HEADER = "x-archestra-caller-trace";

const CALLER_TRACE_KEY = createContextKey("archestra.caller_trace");
const CALLER_LINK_KEY = createContextKey("archestra.caller_link");

type HeaderValue = string | string[] | undefined;

/** The caller's trace context when the active execution continues one. */
export function getCallerTraceContext(
  ctx: Context = context.active(),
): CallerTraceContext | undefined {
  return ctx.getValue(CALLER_TRACE_KEY) as CallerTraceContext | undefined;
}

/**
 * Read a request's `traceparent` and `tracestate`. Null when the parent is
 * missing or is not a valid W3C trace context, so the caller of this function
 * falls back to session grouping.
 */
export function readCallerTraceContext(
  headers: Record<string, HeaderValue>,
): CallerTraceContext | null {
  const traceparent = headers.traceparent;
  if (typeof traceparent !== "string") return null;
  const candidate = { traceparent: traceparent.trim() };
  if (!toSpanContext(candidate)) return null;
  const tracestate = Array.isArray(headers.tracestate)
    ? headers.tracestate.join(",")
    : headers.tracestate;
  // A tracestate that cannot be kept is dropped, as the specification asks;
  // the parent is still valid without it.
  return tracestate && tracestate.length <= MAX_TRACESTATE_LENGTH
    ? { ...candidate, tracestate }
    : candidate;
}

/**
 * Select continuation for everything that runs in the returned context. The
 * caller's span becomes the parent unless a span of that trace is already
 * active, which then stays the parent.
 */
function continueCallerTrace(
  base: Context,
  caller: CallerTraceContext,
): Context {
  const remote = toSpanContext(caller);
  return remote ? withParent(base, caller, remote) : base;
}

/**
 * Have the next span started in the returned context link back to the
 * caller's span, while staying in its own trace. Only that span gets the link
 * (see `takeCallerLink`).
 */
function linkCallerTrace(base: Context, caller: CallerTraceContext): Context {
  const remote = toSpanContext(caller);
  return remote ? base.setValue(CALLER_LINK_KEY, remote) : base;
}

/** Continue or link the caller's trace, as `caller` says; null changes nothing. */
export function applyCallerTrace(
  base: Context,
  caller: CallerTrace | null,
): Context {
  if (!caller) return base;
  return caller.continued
    ? continueCallerTrace(base, caller.context)
    : linkCallerTrace(base, caller.context);
}

/**
 * The link a run's span takes to its caller's span, and the context to start
 * it in, which no longer carries the link: the spans under it, delegated
 * agents' included, are already connected to the caller through it.
 */
export function takeCallerLink(ctx: Context): {
  links: Link[];
  ctx: Context;
} {
  const caller = ctx.getValue(CALLER_LINK_KEY) as SpanContext | undefined;
  if (!caller) return { links: [], ctx };
  return {
    links: [
      { context: caller, attributes: { [ATTR_ARCHESTRA_LINK_KIND]: "caller" } },
    ],
    ctx: ctx.deleteValue(CALLER_LINK_KEY),
  };
}

/** The header a model call sends the LLM Proxy; empty outside the mode. */
export function callerTraceLoopbackHeader(
  ctx: Context = context.active(),
): Record<string, string> {
  const caller = getCallerTraceContext(ctx);
  const parent = callerTraceHeaders(ctx);
  if (!caller || !parent.traceparent) return {};
  return { [CALLER_TRACE_HEADER]: JSON.stringify({ caller, parent }) };
}

/**
 * The LLM Proxy's side of `callerTraceLoopbackHeader`. The caller of this
 * function has verified that the request came from this process.
 */
export function resumeCallerTrace(base: Context, header: unknown): Context {
  if (typeof header !== "string") return base;
  let sent: { caller?: unknown; parent?: unknown };
  try {
    sent = JSON.parse(header);
  } catch {
    return base;
  }
  const caller = readCallerTraceContext(asHeaders(sent?.caller));
  const parent = readCallerTraceContext(asHeaders(sent?.parent));
  const parentSpan = parent && toSpanContext(parent);
  if (!caller || !parentSpan) return base;
  return withParent(base, caller, parentSpan);
}

/**
 * Headers that hand the active span to the next HTTP hop of an execution that
 * continues a caller's trace. Empty for every other execution.
 */
export function callerTraceHeaders(
  ctx: Context = context.active(),
): Record<string, string> {
  if (!getCallerTraceContext(ctx)) return {};
  return traceContextHeaders(ctx);
}

/**
 * W3C `traceparent` and `tracestate` for the active span, whatever the run's
 * trace mode. Empty when no span is active, as when tracing is off.
 */
export function traceContextHeaders(
  ctx: Context = context.active(),
): Record<string, string> {
  const span = trace.getSpanContext(ctx);
  if (!span || !trace.isSpanContextValid(span)) return {};
  const flags = span.traceFlags.toString(16).padStart(2, "0");
  const tracestate = span.traceState?.serialize();
  return {
    traceparent: `00-${span.traceId}-${span.spanId}-${flags}`,
    ...(tracestate ? { tracestate } : {}),
  };
}

// === Internal helpers ===

const TRACEPARENT =
  /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;
const MAX_TRACESTATE_LENGTH = 512;

function withParent(
  base: Context,
  caller: CallerTraceContext,
  parent: SpanContext,
): Context {
  const ctx = base.setValue(CALLER_TRACE_KEY, caller);
  return trace.getSpanContext(ctx)?.traceId === parent.traceId
    ? ctx
    : trace.setSpanContext(ctx, parent);
}

function asHeaders(value: unknown): Record<string, HeaderValue> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, HeaderValue>)
    : {};
}

function toSpanContext(caller: CallerTraceContext): SpanContext | null {
  const match = TRACEPARENT.exec(caller.traceparent);
  if (!match) return null;
  const [, version, traceId, spanId, flags, rest] = match;
  // Version ff is forbidden, and version 00 has exactly four fields.
  if (version === "ff" || (version === "00" && rest)) return null;
  const spanContext: SpanContext = {
    traceId,
    spanId,
    traceFlags: Number.parseInt(flags, 16) & 0x01,
    isRemote: true,
    ...(caller.tracestate
      ? { traceState: createTraceState(caller.tracestate) }
      : {}),
  };
  return trace.isSpanContextValid(spanContext) ? spanContext : null;
}
