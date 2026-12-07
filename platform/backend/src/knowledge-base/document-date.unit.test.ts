import { describe, expect, it } from "vitest";
import { documentDate } from "./document-date";

const NOW = new Date("2026-12-07T18:00:00Z");

function dateOf(title: string, metadata: Record<string, unknown> | null) {
  const time = documentDate({ title, metadata }, NOW);
  return time === null ? null : new Date(time).toISOString().slice(0, 10);
}

describe("documentDate", () => {
  it("prefers the title date over creation and edit times", () => {
    // An old note edited today stays dated by the day it covers.
    expect(
      dateOf("Daily meeting 2026-11-20", {
        createdTime: "2026-11-20T09:00:00Z",
        modifiedTime: "2026-12-07T15:00:00Z",
      }),
    ).toBe("2026-11-20");
  });

  it("prefers the creation time over the edit time", () => {
    expect(
      dateOf("Daily meeting notes", {
        modifiedTime: "2026-12-07T15:00:00Z",
        createdTime: "2026-11-20T09:00:00Z",
      }),
    ).toBe("2026-11-20");
  });

  it("falls back to the edit time, in the formats connectors store", () => {
    expect(
      dateOf("Account plan", {
        lastModifiedDate: "2026-12-01T10:00:00.000+0000",
      }),
    ).toBe("2026-12-01");
    expect(dateOf("Account plan", null)).toBeNull();
    expect(dateOf("Account plan", { modifiedTime: "soon" })).toBeNull();
  });

  it.each([
    ["Standup 2026/12/03", "2026-12-03"],
    ["Standup - Dec 3, 2026", "2026-12-03"],
    ["Standup December 3rd 2026", "2026-12-03"],
    ["Standup 3 December 2026", "2026-12-03"],
    ["Sprint review 2026-11-23 to 2026-12-04", "2026-12-04"],
  ])("reads the title %s as %s", (title, expected) => {
    expect(dateOf(title, null)).toBe(expected);
  });

  it("ignores ambiguous and impossible title dates", () => {
    const created = { createdTime: "2026-11-20T09:00:00Z" };
    expect(dateOf("Standup 12/03/2026", created)).toBe("2026-11-20");
    expect(dateOf("Standup 2026-02-30", created)).toBe("2026-11-20");
    // Not dates: a version number and a word that starts like a month.
    expect(dateOf("IDE 2024.1.2 release notes", created)).toBe("2026-11-20");
    expect(dateOf("Marketing 3 2026 plan", created)).toBe("2026-11-20");
  });

  it("treats a title dated in the future as undated", () => {
    // Tomorrow's agenda must not fall back to being created today.
    const created = { createdTime: "2026-12-07T09:00:00Z" };
    expect(dateOf("Planning agenda 2026-12-09", created)).toBeNull();
    // It is already December 8 east of UTC, so that title is not the future.
    expect(dateOf("Standup 2026-12-08", created)).toBe("2026-12-08");
  });
});
