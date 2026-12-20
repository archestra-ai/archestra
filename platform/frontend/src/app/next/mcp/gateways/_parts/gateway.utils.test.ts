import { describe, expect, it } from "vitest";
import {
  collectPinReasons,
  identityChanges,
  pinnedTileOrder,
} from "./gateway.utils";

describe("pinned tiles", () => {
  it("merges the reasons of a gateway pinned twice", () => {
    expect(
      collectPinReasons([
        ["p1", "Personal"],
        ["p1", "Connect default"],
        [null, "Connect default"],
      ]),
    ).toEqual([{ id: "p1", reasons: ["Personal", "Connect default"] }]);
  });

  it("puts automatic pins first and shows each gateway once", () => {
    expect(
      pinnedTileOrder({
        automatic: [{ id: "p1", reasons: ["Personal"] }],
        pinnedIds: ["g2", "p1", "g3"],
      }),
    ).toEqual([
      { id: "p1", reasons: ["Personal"], unpinnable: false },
      { id: "g2", reasons: null, unpinnable: true },
      { id: "g3", reasons: null, unpinnable: true },
    ]);
  });
});

describe("identityChanges", () => {
  const saved = { name: "Ops", icon: null, description: "" };

  it("names each changed field", () => {
    expect(
      identityChanges(saved, { name: "Ops 2", icon: "🛠", description: "x" }),
    ).toEqual(["Name", "Icon", "Description"]);
  });

  it("ignores surrounding spaces", () => {
    expect(
      identityChanges(saved, { name: " Ops ", icon: null, description: " " }),
    ).toEqual([]);
  });
});
