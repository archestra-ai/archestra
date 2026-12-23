import { describe, expect, test } from "vitest";
import { isInterceptedHost, resolveInterceptedRoute } from "./routes";

describe("isInterceptedHost", () => {
  test.each([
    ["api.anthropic.com", 443, false],
    ["MY-Resource.Services.AI.Azure.com", 443, true],
    ["bedrock-runtime.us-east-1.amazonaws.com", 443, true],
    ["bedrock-runtime-fips.us-gov-west-1.amazonaws.com", 443, true],
    ["my-resource.services.ai.azure.com", 443, true],
    ["my-resource.services.ai.azure.com", 8443, false],
    ["bedrock.us-east-1.amazonaws.com", 443, false],
    ["services.ai.azure.com", 443, false],
    ["evil.com.services.ai.azure.com.example.org", 443, false],
    ["aiplatform.googleapis.com", 443, true],
    ["us-east5-aiplatform.googleapis.com", 443, true],
    ["oauth2.googleapis.com", 443, false],
    ["downloads.claude.ai", 443, false],
    ["github.com", 443, false],
  ])("%s:%i → %s", (hostname, port, expected) => {
    expect(isInterceptedHost(hostname, port)).toBe(expected);
  });
});

describe("resolveInterceptedRoute", () => {
  test("api.anthropic.com is not opened", () => {
    expect(
      resolveInterceptedRoute({
        hostname: "api.anthropic.com",
        method: "POST",
        url: "/v1/messages",
      }),
    ).toEqual({ kind: "origin" });
  });

  test("Bedrock model calls go to the Bedrock route", () => {
    for (const action of [
      "invoke",
      "invoke-with-response-stream",
      "converse",
      "converse-stream",
    ]) {
      expect(
        resolveInterceptedRoute({
          hostname: "bedrock-runtime.us-east-1.amazonaws.com",
          method: "POST",
          url: `/model/us.anthropic.claude-haiku-5-5/${action}`,
        }),
      ).toEqual({
        kind: "llm-proxy",
        url: `/v1/bedrock/model/us.anthropic.claude-haiku-5-5/${action}`,
      });
    }
    expect(
      resolveInterceptedRoute({
        hostname: "bedrock-runtime.us-east-1.amazonaws.com",
        method: "POST",
        url: "/model/a%3Ab/invoke/extra",
      }),
    ).toEqual({ kind: "origin" });
  });

  test("Foundry's Anthropic messages go to the Anthropic route with the key renamed", () => {
    expect(
      resolveInterceptedRoute({
        hostname: "my-resource.services.ai.azure.com",
        method: "POST",
        url: "/anthropic/v1/messages?beta=true",
      }),
    ).toEqual({
      kind: "llm-proxy",
      url: "/v1/anthropic/v1/messages?beta=true",
      renameHeaders: { "api-key": "x-api-key" },
    });
    expect(
      resolveInterceptedRoute({
        hostname: "my-resource.services.ai.azure.com",
        method: "POST",
        url: "/anthropic/v1/messages/count_tokens",
      }),
    ).toEqual({
      kind: "llm-proxy",
      url: "/v1/anthropic/v1/messages/count_tokens",
      renameHeaders: { "api-key": "x-api-key" },
    });
    for (const [method, url] of [
      ["POST", "/openai/v1/chat/completions"],
      ["GET", "/anthropic/v1/models"],
      ["POST", "/anthropic/v1/messages/batches"],
    ]) {
      expect(
        resolveInterceptedRoute({
          hostname: "my-resource.services.ai.azure.com",
          method,
          url,
        }),
      ).toEqual({ kind: "origin" });
    }
  });

  test("Vertex AI Claude calls go to the Anthropic route with the model from the URL", () => {
    const base =
      "/v1/projects/my-project/locations/us-east5/publishers/anthropic/models";
    expect(
      resolveInterceptedRoute({
        hostname: "us-east5-aiplatform.googleapis.com",
        method: "POST",
        url: `${base}/claude-haiku-5-5:streamRawPredict`,
      }),
    ).toEqual({
      kind: "llm-proxy",
      url: "/v1/anthropic/v1/messages",
      vertex: { model: "claude-haiku-5-5", stream: true },
    });
    expect(
      resolveInterceptedRoute({
        hostname: "aiplatform.googleapis.com",
        method: "POST",
        url: `${base}/claude-haiku-4-5%4020251001:rawPredict`,
      }),
    ).toEqual({
      kind: "llm-proxy",
      url: "/v1/anthropic/v1/messages",
      vertex: { model: "claude-haiku-4-5@20251001", stream: false },
    });
    expect(
      resolveInterceptedRoute({
        hostname: "aiplatform.googleapis.com",
        method: "POST",
        url: `${base}/count-tokens:rawPredict`,
      }),
    ).toEqual({
      kind: "llm-proxy",
      url: "/v1/anthropic/v1/messages/count_tokens",
      vertex: { model: null, stream: false },
    });
  });

  test("other Vertex AI calls are relayed to Google", () => {
    for (const url of [
      "/v1/projects/p/locations/l/publishers/google/models/gemini-3:generateContent",
      "/v1/projects/p/locations/l/publishers/anthropic/models/claude-haiku-5-5",
      "/v1/projects/p/locations/l/publishers/anthropic/models/count-tokens:streamRawPredict",
    ]) {
      expect(
        resolveInterceptedRoute({
          hostname: "aiplatform.googleapis.com",
          method: "POST",
          url,
        }),
      ).toEqual({ kind: "origin" });
    }
  });
});
