import { describe, expect, it } from "vitest";
import { summarizeWork } from "./work-line.utils";

const settled = {
  hookCount: 0,
  hasThinking: false,
  isLive: false,
  endedEarly: false,
  seconds: undefined,
};

describe("summarizeWork", () => {
  it("asks for the approval before anything else", () => {
    expect(
      summarizeWork({ ...settled, calls: ["completed", "approval-requested"] }),
    ).toEqual({
      title: "Waiting for your approval",
      tone: "warning",
      statuses: [],
    });
  });

  it("names each kind of trouble once", () => {
    expect(
      summarizeWork({
        ...settled,
        calls: [
          "error",
          "error",
          "blocked",
          "denied",
          "cancelled",
          "completed",
        ],
      }),
    ).toMatchObject({
      title: "Made 6 tool calls",
      statuses: [
        { label: "2 failed" },
        { label: "1 blocked" },
        { label: "1 declined" },
        { label: "1 cancelled" },
      ],
    });
  });

  it("says a call was declined without also counting it", () => {
    expect(summarizeWork({ ...settled, calls: ["denied"] })).toEqual({
      title: "1 tool call declined",
      tone: "muted",
      statuses: [],
    });
  });

  it.each([
    [1, "Made 1 tool call in 1 second"],
    [59, "Made 1 tool call in 59 seconds"],
    [60, "Made 1 tool call in 1 minute"],
    [250, "Made 1 tool call in 4 minutes"],
  ])("writes %i seconds in words", (seconds, title) => {
    expect(
      summarizeWork({ ...settled, calls: ["completed"], seconds }).title,
    ).toBe(title);
  });

  it("counts a loaded skill as a call, and names work that did only that", () => {
    const calls = ["completed", "completed", "completed"] as const;
    expect(summarizeWork({ ...settled, calls, skillCount: 1 }).title).toBe(
      "Made 3 tool calls",
    );
    expect(summarizeWork({ ...settled, calls, skillCount: 3 }).title).toBe(
      "Loaded 3 skills",
    );
    expect(
      summarizeWork({
        ...settled,
        calls: ["running"],
        skillCount: 1,
        isLive: true,
      }).title,
    ).toBe("Loading skill");
  });

  it("names hooks when they are all that ran", () => {
    expect(summarizeWork({ ...settled, calls: [], hookCount: 2 }).title).toBe(
      "Ran 2 hooks",
    );
  });
});
