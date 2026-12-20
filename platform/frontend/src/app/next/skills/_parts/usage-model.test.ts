import { describe, expect, it } from "vitest";
import {
  buildUsageModel,
  emptyUsageText,
  formatShare,
  OTHERS_COLOR,
} from "./usage-model";

const NOW = Date.parse("2026-06-10T12:00:00Z");

describe("buildUsageModel", () => {
  it("draws a 30-day axis when there are no statistics", () => {
    const model = buildUsageModel(null, NOW);
    expect(model.days).toHaveLength(30);
    expect(model.series).toEqual([]);
    expect(model.summary).toMatchObject({
      totalUses: 0,
      actorCount: 0,
      busiestDay: null,
      windowDays: 30,
    });
  });

  it("names five people and folds the rest into others", () => {
    const users = Array.from({ length: 7 }, (_, index) => ({
      userId: `user-${index}`,
      name: `User ${index}`,
      kind: "user" as const,
      total: 10 - index,
    }));
    const model = buildUsageModel(
      {
        since: "2026-06-03T12:00:00Z",
        users,
        daily: [
          { date: "2026-06-09", userId: "user-0", count: 4 },
          { date: "2026-06-09", userId: "user-6", count: 2 },
          { date: "2026-06-09", userId: "user-5", count: 1 },
          { date: "2026-06-10", userId: "user-1", count: 1 },
        ],
      },
      NOW,
    );
    expect(model.series.map((entry) => entry.key)).toEqual([
      "u0",
      "u1",
      "u2",
      "u3",
      "u4",
      "others",
    ]);
    expect(model.series.at(-1)?.label).toBe("2 others");
    expect(model.actors).toHaveLength(7);
    expect(model.actors[6].color).toBe(OTHERS_COLOR);
    // Eight UTC days touched by a seven-day window that starts at noon.
    expect(model.days).toHaveLength(8);
    expect(model.summary.windowDays).toBe(7);
    const june9 = model.days[6];
    expect(june9.u0).toBe(4);
    expect(june9.others).toBe(3);
    expect(model.summary.busiestDay?.count).toBe(7);
    expect(model.summary.totalUses).toBe(10 + 9 + 8 + 7 + 6 + 5 + 4);
  });

  it("labels actors who aren't ordinary people", () => {
    const model = buildUsageModel(
      {
        since: "2026-06-03T12:00:00Z",
        users: [
          { userId: null, name: null, kind: "unattributed", total: 2 },
          { userId: "sa", name: "CI bot", kind: "service_account", total: 1 },
          { userId: "gone", name: null, kind: "user", total: 1 },
        ],
        daily: [],
      },
      NOW,
    );
    expect(model.actors.map((row) => [row.label, row.badge])).toEqual([
      ["Unattributed", "No signed-in user"],
      ["CI bot", "Service account"],
      ["Deleted user", null],
    ]);
    // The unattributed bucket is not a person.
    expect(model.summary.actorCount).toBe(2);
  });
});

describe("formatShare", () => {
  it("rounds, and shows tiny shares as <1%", () => {
    expect(formatShare(1, 3)).toBe("33%");
    expect(formatShare(1, 1000)).toBe("<1%");
    expect(formatShare(0, 0)).toBe("0%");
  });
});

describe("emptyUsageText", () => {
  const phrase = () => "yesterday";

  it("says a never-used skill has not been activated", () => {
    expect(
      emptyUsageText({ usageCount: 0, lastUsedAt: null }, 30, phrase),
    ).toEqual({
      title: "No activations yet",
      description: "This skill has not been activated.",
    });
  });

  it("points at older use outside the window", () => {
    expect(
      emptyUsageText(
        { usageCount: 3, lastUsedAt: "2026-01-01T00:00:00Z" },
        30,
        phrase,
      ),
    ).toEqual({
      title: "No activations in the last 30 days",
      description:
        "It has been activated 3 times in total, most recently yesterday. This covers the last 30 days.",
    });
  });
});
