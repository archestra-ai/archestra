import { describe, expect, it } from "vitest";
import {
  getFrontendBrowserSentryOptions,
  isBrowserNetworkFailure,
} from "./error-reporting-options";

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
    enabled: true,
    dsn: "https://key@errors.example.com/1",
    environment: "staging",
    errorsOnly: true,
  });
  const send = beforeSend as (event: object) => object | null;

  it("drops a network failure", () => {
    expect(send(exceptionEvent("TypeError", "Failed to fetch"))).toBeNull();
  });

  it("still sends, scrubbed, any other error", () => {
    const sent = send({
      ...exceptionEvent("TypeError", "x is undefined"),
      user: { id: "u1", email: "someone@example.com" },
    });
    expect(sent).toMatchObject({ user: { id: "u1" } });
    expect((sent as { user: object }).user).not.toHaveProperty("email");
  });
});
