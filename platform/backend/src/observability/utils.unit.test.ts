import { describe, expect, test } from "vitest";
import {
  isDesktopTunnelPoll,
  isLongLivedMcpStream,
  isNoiseRoute,
  isNoisyMcpGatewayGetRoute,
  isNoisyMcpGatewayTransactionName,
  isNoisyTransactionName,
  isPolledLogListRoute,
  isStandaloneDbQuery,
} from "./utils";

describe("isNoiseRoute", () => {
  test("should match /health", () => {
    expect(isNoiseRoute("/health")).toBe(true);
  });

  test("should match /ready", () => {
    expect(isNoiseRoute("/ready")).toBe(true);
  });

  test("should match /metrics", () => {
    expect(isNoiseRoute("/metrics")).toBe(true);
  });

  test("should match /metrics with subpath", () => {
    expect(isNoiseRoute("/metrics/prometheus")).toBe(true);
  });

  test("should match /.well-known/oauth- prefixed routes", () => {
    expect(isNoiseRoute("/.well-known/oauth-authorization-server")).toBe(true);
  });

  test("should match /.well-known/oauth-protected-resource", () => {
    expect(
      isNoiseRoute("/.well-known/oauth-protected-resource/v1/mcp/123"),
    ).toBe(true);
  });

  test("should not match API routes", () => {
    expect(isNoiseRoute("/api/agents")).toBe(false);
  });

  test("should not match MCP gateway", () => {
    expect(isNoiseRoute("/v1/mcp/some-profile-id")).toBe(false);
  });

  test("should not match LLM proxy", () => {
    expect(isNoiseRoute("/v1/openai/chat/completions")).toBe(false);
  });

  test("should not match non-oauth well-known routes", () => {
    expect(isNoiseRoute("/.well-known/acme-challenge/token")).toBe(false);
  });
});

describe("isNoisyMcpGatewayGetRoute", () => {
  test("matches GET requests to the MCP gateway", () => {
    expect(
      isNoisyMcpGatewayGetRoute({
        method: "GET",
        url: "/v1/mcp/some-profile-id",
      }),
    ).toBe(true);
  });

  test("does not match POST requests to the MCP gateway", () => {
    expect(
      isNoisyMcpGatewayGetRoute({
        method: "POST",
        url: "/v1/mcp/some-profile-id",
      }),
    ).toBe(false);
  });

  test("does not match unrelated GET requests", () => {
    expect(
      isNoisyMcpGatewayGetRoute({
        method: "GET",
        url: "/api/agents",
      }),
    ).toBe(false);
  });
});

describe("isNoisyTransactionName", () => {
  test("matches MCP gateway discovery transaction names", () => {
    expect(isNoisyTransactionName("GET /v1/mcp/:profileId")).toBe(true);
    expect(isNoisyTransactionName("GET /v1/mcp/some-profile-id")).toBe(true);
  });

  test("matches health and metrics transaction names", () => {
    expect(isNoisyTransactionName("GET /health")).toBe(true);
    expect(isNoisyTransactionName("GET /ready")).toBe(true);
    expect(isNoisyTransactionName("GET /metrics")).toBe(true);
  });

  test("matches OAuth well-known transaction names", () => {
    expect(
      isNoisyTransactionName("GET /.well-known/oauth-authorization-server"),
    ).toBe(true);
  });

  test("does not match normal application transactions", () => {
    expect(isNoisyTransactionName("POST /v1/mcp/:profileId")).toBe(false);
    expect(isNoisyTransactionName("GET /api/agents")).toBe(false);
  });
});

describe("isNoisyMcpGatewayTransactionName", () => {
  test("matches templated MCP discovery transaction names", () => {
    expect(isNoisyMcpGatewayTransactionName("GET /v1/mcp/:profileId")).toBe(
      true,
    );
  });

  test("matches concrete MCP discovery transaction names", () => {
    expect(
      isNoisyMcpGatewayTransactionName("GET /v1/mcp/some-profile-id"),
    ).toBe(true);
  });

  test("does not match MCP POST transaction names", () => {
    expect(isNoisyMcpGatewayTransactionName("POST /v1/mcp/:profileId")).toBe(
      false,
    );
  });
});

describe("isLongLivedMcpStream", () => {
  test("matches the subscriptions/listen stream", () => {
    expect(isLongLivedMcpStream("subscriptions/listen")).toBe(true);
  });

  test("does not match request-response MCP methods", () => {
    for (const method of [
      "tools/call",
      "tools/list",
      "server/discover",
      "initialize",
    ]) {
      expect(isLongLivedMcpStream(method)).toBe(false);
    }
  });

  test("does not match a span without a recorded method", () => {
    expect(isLongLivedMcpStream(undefined)).toBe(false);
    expect(isLongLivedMcpStream(42)).toBe(false);
  });
});

describe("isPolledLogListRoute", () => {
  test("matches GET on the log and session lists under both paths", () => {
    for (const url of [
      "/api/llm-proxy-logs",
      "/api/llm-proxy-logs/sessions",
      "/api/interactions",
      "/api/interactions/sessions?limit=1&cursor=abc",
    ]) {
      expect(isPolledLogListRoute({ method: "GET", url })).toBe(true);
    }
  });

  test("does not match single-log views or other methods", () => {
    expect(
      isPolledLogListRoute({ method: "GET", url: "/api/interactions/abc" }),
    ).toBe(false);
    expect(
      isPolledLogListRoute({
        method: "GET",
        url: "/api/llm-proxy-logs/sessions/abc/lineage",
      }),
    ).toBe(false);
    expect(
      isPolledLogListRoute({ method: "POST", url: "/api/interactions" }),
    ).toBe(false);
  });
});

describe("isDesktopTunnelPoll", () => {
  test("matches GET on a tunnel's poll", () => {
    expect(
      isDesktopTunnelPoll({ method: "GET", url: "/v1/tunnels/abc/poll" }),
    ).toBe(true);
    expect(
      isDesktopTunnelPoll({ method: "GET", url: "/v1/tunnels/abc/poll?w=30" }),
    ).toBe(true);
  });

  test("does not match the tunnel's other routes or methods", () => {
    expect(
      isDesktopTunnelPoll({ method: "POST", url: "/v1/tunnels/abc/response" }),
    ).toBe(false);
    expect(isDesktopTunnelPoll({ method: "GET", url: "/v1/tunnels/abc" })).toBe(
      false,
    );
    expect(
      isDesktopTunnelPoll({ method: "POST", url: "/v1/tunnels/abc/poll" }),
    ).toBe(false);
  });
});

describe("isStandaloneDbQuery", () => {
  test("is a query under either semantic-convention name", () => {
    expect(isStandaloneDbQuery({ "db.system": "postgresql" })).toBe(true);
    expect(isStandaloneDbQuery({ "db.system.name": "postgresql" })).toBe(true);
  });

  test("is not any other root span", () => {
    expect(isStandaloneDbQuery(undefined)).toBe(false);
    expect(isStandaloneDbQuery({ "task.type": "connector_sync" })).toBe(false);
  });
});
