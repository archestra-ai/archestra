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
});
