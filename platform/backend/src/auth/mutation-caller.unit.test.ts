import { describe, expect, test } from "vitest";
import { mutationCaller, mutationCallerForToolCall } from "./mutation-caller";

describe("mutationCallerForToolCall", () => {
  test.for([
    [
      "a service account's own token",
      { serviceAccountId: "sa" },
      "service_account",
    ],
    [
      "chat acting for a person",
      { serviceAccountId: "sa", userId: "u" },
      "interactive",
    ],
    [
      "a personal token",
      { serviceAccountId: "sa", isUserToken: true },
      "interactive",
    ],
    [
      "a browser-session MCP call",
      { serviceAccountId: "sa", isSessionAuth: true },
      "interactive",
    ],
    ["a user's token", { userId: "u" }, "interactive"],
    ["no token at all", undefined, "interactive"],
  ] as const)("%s is %s", ([, tokenAuth, expected]) => {
    expect(mutationCallerForToolCall(tokenAuth)).toBe(expected);
  });
});

describe("mutationCaller", () => {
  test("a request's caller, filled after its slot opened, reaches later async work", async () => {
    // Mirrors the auth plugin: the slot opens in onRequest, a later hook
    // fills it, and the route handler (a continuation) reads it.
    await new Promise<void>((resolve) => {
      setImmediate(async () => {
        mutationCaller.openRequest();
        expect(mutationCaller.current()).toBe("interactive");
        await Promise.resolve().then(() =>
          mutationCaller.setRequestCaller("service_account"),
        );
        await Promise.resolve();
        expect(mutationCaller.current()).toBe("service_account");
        resolve();
      });
    });
  });

  test("only a service account's sign-in lifts the lock; an unclassified request stays interactive", () => {
    mutationCaller.run("service_account", () => {
      mutationCaller.openRequest();
      expect(mutationCaller.current()).toBe("interactive");
      mutationCaller.setRequestCaller(undefined);
      expect(mutationCaller.current()).toBe("interactive");
      mutationCaller.setRequestCaller("session");
      expect(mutationCaller.current()).toBe("interactive");
      mutationCaller.setRequestCaller("api_key");
      expect(mutationCaller.current()).toBe("interactive");
    });
  });

  test("a tool call binds its own caller without changing the request's", () => {
    mutationCaller.run("interactive", () => {
      const inner = mutationCaller.run("service_account", () =>
        mutationCaller.current(),
      );
      expect(inner).toBe("service_account");
      expect(mutationCaller.current()).toBe("interactive");
    });
  });
});
