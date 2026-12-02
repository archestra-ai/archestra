import { describe, expect, test } from "vitest";
import {
  isLongLivedMcpStream,
  isNoiseRoute,
  isNoisyMcpGatewayGetRoute,
  isNoisyTransactionName,
  isPolledLogListRoute,
} from "./utils";

describe("isNoiseRoute", () => {
  test("should match /health", () => {
    expect(isNoiseRoute("/health")).toBe(true);
  });

  test("should match /metrics", () => {
    expect(isNoiseRoute("/metrics")).toBe(true);
  });

  test("should match /.well-known/oauth- prefixed routes", () => {
    expect(isNoiseRoute("/.well-known/oauth-authorization-server")).toBe(true);
  });

  test("should not match API routes", () => {
    expect(isNoiseRoute("/api/agents")).toBe(false);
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

  test("does not match normal application transactions", () => {
    expect(isNoisyTransactionName("POST /v1/mcp/:profileId")).toBe(false);
    expect(isNoisyTransactionName("GET /api/agents")).toBe(false);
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
