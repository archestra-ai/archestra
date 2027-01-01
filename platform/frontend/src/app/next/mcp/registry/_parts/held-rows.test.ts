import { describe, expect, it } from "vitest";
import { heldOffset, withHeldRows } from "./held-rows";

const row = (id: string) => ({ id });
const ids = (rows: { id: string }[]) => rows.map(({ id }) => id).join("");

describe("rows added from a list", () => {
  const all = "abcdefgh".split("").map(row);
  const held = (id: string) => ({
    index: "abcdefgh".indexOf(id),
    row: row(id),
  });
  const page = (added: string, offset: number, limit: number) => {
    const gone = added.split("").filter(Boolean).map(held);
    const left = all.filter(({ id }) => !added.includes(id));
    const from = heldOffset(gone, offset);
    return ids(
      withHeldRows({
        rows: left.slice(from, from + limit),
        gone,
        offset,
        limit,
      }),
    );
  };

  it("keep their place on every page, and pull no other row in", () => {
    for (const added of ["", "b", "db", "af", "abcde"]) {
      expect(page(added, 0, 5)).toBe("abcde");
      expect(page(added, 3, 3)).toBe("def");
      expect(page(added, 6, 3)).toBe("gh");
    }
  });

  it("show once while the server still lists them", () => {
    expect(
      ids(
        withHeldRows({
          rows: all.slice(0, 5),
          gone: [held("b")],
          offset: 0,
          limit: 5,
        }),
      ),
    ).toBe("abcde");
  });
});
