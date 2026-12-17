import { describe, expect, test } from "vitest";
import {
  ChatTurnRequestSchema,
  CuratorOutputSchema,
} from "./dreamer-curator-ipc";

describe("CuratorOutputSchema", () => {
  test("a skip carries one of the known categories and a detail", () => {
    const skipped = {
      insight_id: "i-1",
      category: "no_matching_sink",
      detail: "a recurring triage with no sink yet",
    };
    expect(CuratorOutputSchema.parse({ skipped: [skipped] })).toEqual({
      skipped: [skipped],
    });
  });

  test.each([
    { insight_id: "i-1", category: "boring", detail: "d" },
    { insight_id: "i-1", reason: "free text" },
    { insight_id: "i-1", category: "dismissed" },
  ])("rejects the skip %o", (skip) => {
    expect(CuratorOutputSchema.safeParse({ skipped: [skip] }).success).toBe(
      false,
    );
  });
});

describe("ChatTurnRequestSchema", () => {
  const frame = {
    token: "t",
    purpose: "agent",
    cache: "system_and_last",
    messages: [{ role: "user", content: "brief" }],
    tools: [],
  };

  test.each(["none", "system", "system_and_last"])(
    "takes the cache breakpoints %s",
    (cache) => {
      expect(ChatTurnRequestSchema.parse({ ...frame, cache }).cache).toBe(
        cache,
      );
    },
  );

  test("rejects an unknown or a missing cache field", () => {
    const { cache: _, ...missing } = frame;
    for (const turn of [{ ...frame, cache: "conversation" }, missing]) {
      expect(ChatTurnRequestSchema.safeParse(turn).success).toBe(false);
    }
  });
});
