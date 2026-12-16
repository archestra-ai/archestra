import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { propagation } from "@opentelemetry/api";
import type { UpstreamHttpTarget } from "@/clients/mcp-files/stateless-upstream";
import { callerTraceHeaders } from "@/observability/tracing/caller-trace";
import { infrastructureSpansEnabled } from "@/observability/tracing/infrastructure-spans";

/**
 * The SDK's Streamable HTTP transport, keeping the address, headers and fetch
 * it was built with.
 *
 * Requests the pooled 2025-11-25 session cannot carry (see
 * `mcp-files/stateless-upstream.ts`) go to the same server with exactly the
 * same credentials; reading them back from here means they are never resolved
 * a second, possibly different, way.
 */
export class UpstreamHttpTransport extends StreamableHTTPClientTransport {
  readonly httpTarget: UpstreamHttpTarget;

  constructor(params: {
    url: URL;
    sessionId?: string;
    headers: Record<string, string>;
    credentialHeaders: Record<string, string>;
    fetch: FetchLike;
    signsRequests: boolean;
  }) {
    const fetch = withCallerTrace(params.fetch);
    super(params.url, {
      sessionId: params.sessionId,
      requestInit: { headers: new Headers(params.headers) },
      fetch,
    });
    this.httpTarget = {
      url: params.url,
      headers: params.headers,
      credentialHeaders: params.credentialHeaders,
      fetch,
      signsRequests: params.signsRequests,
    };
  }
}

// === Internal helpers ===

/**
 * Hands the calling span to the MCP server when the run continues its
 * caller's trace, so the server's spans join that trace too. A transport is
 * pooled and shared between callers, so this is decided per request from the
 * context of the call being made; every other call is sent as before.
 */
function withCallerTrace(baseFetch: FetchLike): FetchLike {
  return (url, init) => {
    const traceHeaders = callerTraceHeaders();
    // The outgoing-HTTP instrumentation, when it runs, already writes the
    // header for its own span; a second one would make both unreadable.
    if (!traceHeaders.traceparent || instrumentationWritesTraceparent()) {
      return baseFetch(url, init);
    }
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(traceHeaders)) {
      headers.set(name, value);
    }
    return baseFetch(url, { ...init, headers });
  };
}

function instrumentationWritesTraceparent(): boolean {
  return (
    infrastructureSpansEnabled() && propagation.fields().includes("traceparent")
  );
}
