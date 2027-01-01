import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { memoryFlightRecorder } from "./memory-flight-recorder";
import { RequestTracker, registerRequestTracking } from "./request-tracker";

vi.mock("@/logging");

const MIB = 1024 * 1024;

describe("RequestTracker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T10:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("lists the requests in flight, busiest route first", () => {
    const tracker = new RequestTracker();
    tracker.begin("GET /api/agents");
    tracker.begin("POST /v1/messages");
    tracker.begin("POST /v1/messages");

    expect(tracker.describe()).toEqual([
      "requests in flight=3: POST /v1/messages x2, GET /api/agents x1",
    ]);

    tracker.end({
      route: "POST /v1/messages",
      requestBytes: 10,
      responseBytes: 10,
    });
    tracker.end({
      route: "POST /v1/messages",
      requestBytes: 10,
      responseBytes: 10,
    });
    tracker.end({
      route: "GET /api/agents",
      requestBytes: 0,
      responseBytes: 10,
    });

    expect(tracker.describe()).toEqual(["requests in flight=0"]);
  });

  test("remembers the largest bodies of the last five minutes", () => {
    const tracker = new RequestTracker();
    const finish = (route: string, responseMib: number, requestMib = 0) => {
      tracker.begin(route);
      tracker.end({
        route,
        requestBytes: requestMib * MIB,
        responseBytes: responseMib * MIB,
      });
    };

    finish("GET /api/llm/logs", 48);
    vi.setSystemTime(new Date("2026-01-01T10:02:00.000Z"));
    finish("POST /api/files", 0, 12.5);
    // Ordinary traffic is not remembered.
    finish("GET /api/agents", 0.2);

    expect(tracker.describe()).toEqual([
      "requests in flight=0",
      "large body: GET /api/llm/logs response=48MiB request=0MiB at 2026-01-01T10:00:00.000Z",
      "large body: POST /api/files response=0MiB request=12.5MiB at 2026-01-01T10:02:00.000Z",
    ]);

    vi.setSystemTime(new Date("2026-01-01T10:06:00.000Z"));

    expect(tracker.describe()).toEqual([
      "requests in flight=0",
      "large body: POST /api/files response=0MiB request=12.5MiB at 2026-01-01T10:02:00.000Z",
    ]);
  });

  test("keeps the largest bodies when more arrive than it remembers", () => {
    const tracker = new RequestTracker();
    tracker.begin("GET /api/export");
    tracker.end({
      route: "GET /api/export",
      requestBytes: 0,
      responseBytes: 900 * MIB,
    });
    for (let i = 0; i < 150; i++) {
      tracker.begin("GET /api/list");
      tracker.end({
        route: "GET /api/list",
        requestBytes: 0,
        responseBytes: 2 * MIB,
      });
    }

    expect(tracker.describe()[1]).toBe(
      "large body: GET /api/export response=900MiB request=0MiB at 2026-01-01T10:00:00.000Z",
    );
  });
});

describe("registerRequestTracking", () => {
  test("tracks a request by its route pattern until its response closes", async () => {
    const register = vi.spyOn(memoryFlightRecorder, "registerWorkloadSource");
    const fastify = Fastify();
    registerRequestTracking(fastify);
    const describeRequests = register.mock.calls[0][1];

    let duringRequest: string[] = [];
    fastify.get("/api/agents/:id", async () => {
      duringRequest = describeRequests();
      return { ok: true };
    });
    await fastify.listen({ port: 0, host: "127.0.0.1" });
    const address = fastify.server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const response = await fetch(
        `http://127.0.0.1:${port}/api/agents/secret-id?token=private`,
      );
      await response.text();

      // The pattern, never the identifier or the query.
      expect(duringRequest).toEqual([
        "requests in flight=1: GET /api/agents/:id x1",
      ]);
      await vi.waitFor(() =>
        expect(describeRequests()).toEqual(["requests in flight=0"]),
      );
    } finally {
      await fastify.close();
      register.mockRestore();
    }
  });
});
