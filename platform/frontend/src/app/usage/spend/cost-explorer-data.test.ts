// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  formatCell,
  normalize,
  SAVED_VIEWS,
  splitOptions,
  supports,
} from "./cost-explorer-data";

describe("formatCell", () => {
  it.each([
    [0.002673, "$0.0027"],
    [0.000668, "$0.00067"],
    [0.0000000027, "$2.7e-9"],
    [0.01, "$0.01"],
    [4.5, "$4.50"],
    [42.4, "$42"],
  ])("shows %s of spend as %s", (spend, shown) => {
    expect(formatCell("billed", spend)).toBe(shown);
  });

  it("keeps sub-cent axis ticks distinct", () => {
    const ticks = [1e-9, 2e-9, 3e-9, 0.001, 0.002].map((v) =>
      formatCell("billed", v),
    );

    expect(new Set(ticks).size).toBe(ticks.length);
  });
});

describe("delegation dimensions", () => {
  it.each(["invocation", "parentAgent", "rootAgent"] as const)(
    "groups LLM usage by %s and combines it with the other breakdowns",
    (group) => {
      expect(supports(group, "tokens")).toBe(true);
      expect(supports(group, "billed")).toBe(true);
      // Tool calls and sessions carry no delegation path.
      expect(supports(group, "toolCalls")).toBe(false);
      expect(supports(group, "sessions")).toBe(false);
      expect(splitOptions("tokens", group)).toEqual(
        expect.arrayContaining(["agent", "person", "model", "team"]),
      );
      expect(splitOptions("tokens", "agent")).toContain(group);
    },
  );

  it("drops a delegation split from a metric that cannot carry it", () => {
    expect(
      normalize({
        metric: "sessions",
        group: "agent",
        split: "parentAgent",
        chart: "bars",
      }).split,
    ).toBe("none");
  });

  it("keeps every saved view a valid query", () => {
    for (const view of SAVED_VIEWS) expect(normalize(view.q)).toEqual(view.q);
  });
});
