import { describe, expect, it } from "vitest";
import {
  getFrontendBrowserSentryOptions,
  isBrowserNetworkFailure,
} from "../../sentry.shared";

function exceptionEvent(type: string, value: string) {
  return { exception: { values: [{ type, value }] } };
}

describe("isBrowserNetworkFailure", () => {
  it.each([
    "Failed to fetch",
    "Failed to fetch (localhost:3000)",
    "Failed to fetch (archestra.example.com)",
    "NetworkError when attempting to fetch resource.",
    "Load failed",
    "Load failed (archestra.example.com)",
    "The network connection was lost.",
  ])("drops a TypeError of %j", (message) => {
    expect(isBrowserNetworkFailure(exceptionEvent("TypeError", message))).toBe(
      true,
    );
  });

  it.each([
    ["TypeError", "Failed to fetch dynamically imported module: /assets/a.js"],
    ["Error", "Failed to fetch"],
    ["Error", "Failed to fetch tools from MCP server X: boom"],
    ["TypeError", "Cannot read properties of undefined (reading 'id')"],
  ])("keeps %s %j", (type, message) => {
    expect(isBrowserNetworkFailure(exceptionEvent(type, message))).toBe(false);
  });

  it("keeps events without an exception", () => {
    expect(isBrowserNetworkFailure({ message: "Failed to fetch" })).toBe(false);
  });
});

describe("getFrontendBrowserSentryOptions beforeSend", () => {
  const { beforeSend } = getFrontendBrowserSentryOptions({
    dsn: "https://key@errors.example.com/1",
    environment: "staging",
  });
  const send = beforeSend as (event: object) => object | null;

  it("drops a network failure", () => {
    expect(send(exceptionEvent("TypeError", "Failed to fetch"))).toBeNull();
  });

  it("still sends any other error", () => {
    const event = exceptionEvent("TypeError", "x is undefined");
    expect(send(event)).toBe(event);
  });
});
