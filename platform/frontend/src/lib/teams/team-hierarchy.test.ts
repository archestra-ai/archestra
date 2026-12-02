// @vitest-environment node
import { describe, expect, test } from "vitest";
import {
  describeSubTeamsLeftBehind,
  formatTeamPath,
  getTeamDescendantIds,
} from "./team-hierarchy";

const teams = [
  { id: "root", name: "Company", parentId: null },
  { id: "group", name: "Product", parentId: "root" },
  { id: "team", name: "Platform", parentId: "group" },
  { id: "sibling", name: "Design", parentId: "group" },
  { id: "other", name: "Operations", parentId: null },
];

describe("team hierarchy", () => {
  test("finds descendants at every depth without including siblings", () => {
    expect(getTeamDescendantIds(teams, "root")).toEqual([
      "group",
      "team",
      "sibling",
    ]);
    expect(getTeamDescendantIds(teams, "group")).toEqual(["team", "sibling"]);
    expect(getTeamDescendantIds(teams, "team")).toEqual([]);
  });

  test("formats a team path from the root", () => {
    expect(formatTeamPath(teams, "team")).toBe("Company / Product / Platform");
  });

  test("terminates safely if invalid cyclic data is supplied", () => {
    const cyclic = [
      { id: "a", name: "A", parentId: "b" },
      { id: "b", name: "B", parentId: "a" },
    ];

    expect(getTeamDescendantIds(cyclic, "a")).toEqual(["b"]);
    expect(formatTeamPath(cyclic, "a")).toBe("B / A");
  });

  test("names the direct sub-teams a deleted team leaves behind", () => {
    // Only "group" sits directly under "root"; its own children keep it as
    // their parent.
    expect(describeSubTeamsLeftBehind({ teams, deletedIds: ["root"] })).toBe(
      'Its sub-team "Product" becomes a top-level team and stops inheriting access through it.',
    );
    expect(describeSubTeamsLeftBehind({ teams, deletedIds: ["group"] })).toBe(
      '2 sub-teams ("Platform", "Design") become top-level teams and stop inheriting access through their parent.',
    );
    // Several teams deleted at once: no single team for "its" to mean.
    expect(
      describeSubTeamsLeftBehind({ teams, deletedIds: ["root", "other"] }),
    ).toBe(
      'The sub-team "Product" becomes a top-level team and stops inheriting access through its parent.',
    );
  });

  test("says nothing when no sub-team is left behind", () => {
    expect(
      describeSubTeamsLeftBehind({ teams, deletedIds: ["other"] }),
    ).toBeNull();
    // A sub-team deleted together with its parent is not left behind.
    expect(
      describeSubTeamsLeftBehind({
        teams,
        deletedIds: ["group", "team", "sibling"],
      }),
    ).toBeNull();
  });
});
