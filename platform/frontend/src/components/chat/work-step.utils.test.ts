import { describe, expect, it } from "vitest";
import { layOutSteps, toolStepDetail, toolStepTitle } from "./work-step.utils";

describe("toolStepTitle", () => {
  it("turns a tool's name into words", () => {
    expect(toolStepTitle("tracker__archive_goal")).toBe("Archive goal");
    expect(toolStepTitle("search")).toBe("Search");
  });
});

describe("toolStepDetail", () => {
  it.each([
    [{ id: "G-40", include_tasks: true }, "id: G-40, include_tasks: true"],
    [
      { ids: [1, 2], filter: { open: true } },
      'ids: [1,2], filter: {"open":true}',
    ],
    [{ text: "one\n  two" }, "text: one two"],
    ["plain", "plain"],
    [{}, ""],
    [undefined, ""],
    [null, ""],
  ])("puts %j on one line", (input, detail) => {
    expect(toolStepDetail(input)).toBe(detail);
  });

  it("does not carry a whole file", () => {
    expect(toolStepDetail({ text: "a".repeat(9000) }).length).toBeLessThan(400);
  });
});

describe("layOutSteps", () => {
  const lay = (
    names: [number | undefined, string | null][],
    thoughts: number[],
  ) =>
    layOutSteps({
      entries: names.map(([partIndex, name]) => ({ partIndex, name })),
      thoughts: thoughts.map((partIndex) => ({ partIndex })),
      getRepeatName: (entry) => entry.name,
    }).map((step) =>
      step.kind === "thought"
        ? `thought ${step.thought.partIndex}`
        : step.kind === "call"
          ? `${step.entry.name}`
          : `${step.entries[0].name} x${step.entries.length}`,
    );

  it("joins three or more calls to one tool, and no fewer", () => {
    expect(
      lay(
        [
          [0, "a"],
          [1, "a"],
          [2, "b"],
          [3, "b"],
          [4, "b"],
          [5, "a"],
        ],
        [],
      ),
    ).toEqual(["a", "a", "b x3", "a"]);
  });

  it("puts each thought where it happened and never joins calls across one", () => {
    expect(
      lay(
        [
          [1, "a"],
          [2, "a"],
          [4, "a"],
          [5, "a"],
          [undefined, "b"],
        ],
        [0, 3, 6],
      ),
    ).toEqual(["thought 0", "a", "a", "thought 3", "a", "a", "thought 6", "b"]);
  });

  it("keeps calls without a shared name on rows of their own", () => {
    expect(
      lay(
        [
          [0, null],
          [1, null],
          [2, null],
        ],
        [],
      ),
    ).toEqual(["null", "null", "null"]);
  });
});
