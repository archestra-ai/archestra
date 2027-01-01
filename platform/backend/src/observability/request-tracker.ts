import type { FastifyInstance } from "fastify";
import { memoryFlightRecorder } from "./memory-flight-recorder";

/**
 * Count the requests a server is handling, by route, and remember the
 * largest bodies of the last few minutes, for the memory history a killed
 * process leaves behind (see `memoryFlightRecorder`).
 *
 * A request is in flight from its arrival until its response closes, however
 * that happens: a completed reply, a stream that ends, or a client that went
 * away. Routes are recorded as their patterns (`/api/agents/:id`), so no
 * identifier, query or content is kept.
 */
export function registerRequestTracking(fastify: FastifyInstance): void {
  fastify.addHook("onRequest", (request, reply, done) => {
    const route = `${request.method} ${request.routeOptions.url ?? "unmatched"}`;
    const socket = request.raw.socket;
    const readAtStart = socket?.bytesRead ?? 0;
    const writtenAtStart = socket?.bytesWritten ?? 0;
    const declaredBytes = Number(request.headers["content-length"]);

    requestTracker.begin(route);
    reply.raw.once("close", () => {
      // The bytes this connection moved while the request was on it. Reading
      // had begun before this hook ran, so a declared length is the better
      // figure for a body that arrived with the headers.
      const readBytes = (socket?.bytesRead ?? 0) - readAtStart;
      requestTracker.end({
        route,
        requestBytes: Math.max(
          readBytes,
          Number.isFinite(declaredBytes) ? declaredBytes : 0,
        ),
        responseBytes: (socket?.bytesWritten ?? 0) - writtenAtStart,
      });
    });
    done();
  });

  memoryFlightRecorder.registerWorkloadSource("requests", () =>
    requestTracker.describe(),
  );
}

/** @public — exported for testability */
export class RequestTracker {
  private readonly inFlight = new Map<string, number>();
  private largeBodies: LargeBody[] = [];

  begin(route: string): void {
    this.inFlight.set(route, (this.inFlight.get(route) ?? 0) + 1);
  }

  end(params: {
    route: string;
    requestBytes: number;
    responseBytes: number;
  }): void {
    const { route, requestBytes, responseBytes } = params;
    const remaining = (this.inFlight.get(route) ?? 1) - 1;
    if (remaining > 0) this.inFlight.set(route, remaining);
    else this.inFlight.delete(route);

    if (Math.max(requestBytes, responseBytes) < LARGE_BODY_BYTES) return;
    this.largeBodies.push({
      at: Date.now(),
      route,
      requestBytes,
      responseBytes,
    });
    if (this.largeBodies.length > MAX_LARGE_BODIES) {
      // Full: the smallest goes, so a flood of moderately large bodies
      // cannot push out the one that matters.
      this.largeBodies.sort((a, b) => size(b) - size(a));
      this.largeBodies.length = MAX_LARGE_BODIES;
    }
  }

  /** Requests in flight by route, then the largest recent bodies. */
  describe(): string[] {
    const cutoff = Date.now() - LARGE_BODY_WINDOW_MS;
    this.largeBodies = this.largeBodies.filter((body) => body.at >= cutoff);

    let total = 0;
    for (const count of this.inFlight.values()) total += count;
    const busiest = [...this.inFlight.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_LISTED_ROUTES)
      .map(([route, count]) => `${route} x${count}`);
    const lines = [
      busiest.length > 0
        ? `requests in flight=${total}: ${busiest.join(", ")}`
        : "requests in flight=0",
    ];

    const largest = [...this.largeBodies]
      .sort((a, b) => size(b) - size(a))
      .slice(0, MAX_LISTED_BODIES);
    for (const body of largest) {
      lines.push(
        `large body: ${body.route} response=${toMib(body.responseBytes)}MiB request=${toMib(body.requestBytes)}MiB at ${new Date(body.at).toISOString()}`,
      );
    }
    return lines;
  }
}

// === Internal helpers

type LargeBody = {
  at: number;
  route: string;
  requestBytes: number;
  responseBytes: number;
};

const requestTracker = new RequestTracker();

/** Smaller bodies are ordinary traffic and are not remembered. */
const LARGE_BODY_BYTES = 1024 * 1024;
const LARGE_BODY_WINDOW_MS = 5 * 60_000;
const MAX_LARGE_BODIES = 100;
const MAX_LISTED_BODIES = 5;
const MAX_LISTED_ROUTES = 8;

function size(body: LargeBody): number {
  return Math.max(body.requestBytes, body.responseBytes);
}

function toMib(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}
