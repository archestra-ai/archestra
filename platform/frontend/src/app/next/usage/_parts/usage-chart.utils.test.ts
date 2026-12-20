import { describe, expect, it } from "vitest";
import type { Cube, CubeRow } from "@/app/usage/spend/cost-explorer-data";
import { changeFrom, previousTimeframe, usageChart } from "./usage-chart.utils";

describe("previousTimeframe", () => {
  const now = new Date("2026-12-20T12:00:00.000Z");

  it("is the same length just before a named range", () => {
    expect(previousTimeframe("7d", now)).toBe(
      "custom:2026-12-06T12:00:00.000Z_2026-12-13T12:00:00.000Z",
    );
  });

  it("is the same length just before exact bounds", () => {
    expect(
      previousTimeframe(
        "custom:2026-12-10T00:00:00.000Z_2026-12-12T00:00:00.000Z",
        now,
      ),
    ).toBe("custom:2026-12-08T00:00:00.000Z_2026-12-10T00:00:00.000Z");
  });

  it("has none for all time", () => {
    expect(previousTimeframe("all", now)).toBeUndefined();
  });
});

describe("changeFrom", () => {
  it("compares with the period before, and not with nothing", () => {
    expect(changeFrom(4, 5)).toBe(0.25);
    expect(changeFrom(0, 5)).toBeNull();
    expect(changeFrom(undefined, 5)).toBeNull();
  });
});

describe("usageChart", () => {
  const base = {
    metric: "requests" as const,
    title: "Requests by model",
    pending: false,
    empty: "No requests in this range.",
  };

  it("draws the first 7 rows over time and folds the rest into one grey series", () => {
    const cube = cubeOf(
      Array.from({ length: 9 }, (_, n) => row(`m${n}`, [n, n])),
    );
    const chart = usageChart({
      ...base,
      cube,
      kind: "bars",
      split: false,
      focus: new Set(),
    });
    expect(chart.kind).toBe("stacked-bar");
    expect(chart.series.map((each) => each.label)).toEqual([
      ...["m0", "m1", "m2", "m3", "m4", "m5", "m6"],
      "2 more",
    ]);
    expect(chart.series.at(-1)).toMatchObject({
      other: true,
      values: [15, 15],
    });
  });

  it("keeps a compared row's colour from its place in the table", () => {
    const cube = cubeOf([row("a", [1, 1]), row("b", [2, 2]), row("c", [3, 3])]);
    const chart = usageChart({
      ...base,
      cube,
      kind: "lines",
      split: false,
      focus: new Set(["c"]),
    });
    expect(chart.series).toEqual([
      expect.objectContaining({ label: "c", slot: 3 }),
    ]);
  });

  it("draws a split as one bar per row, its parts the split's values", () => {
    const cube = cubeOf([
      {
        ...row("Team A", [5]),
        children: [
          { key: "x", label: "Model X", total: 3, series: [3] },
          { key: "y", label: "Model Y", total: 2, series: [2] },
        ],
      },
    ]);
    cube.splitKeys = [
      { key: "x", label: "Model X", total: 3 },
      { key: "y", label: "Model Y", total: 2 },
    ];
    const chart = usageChart({
      ...base,
      cube,
      kind: "bars",
      split: true,
      focus: new Set(),
    });
    expect(chart.axis).toEqual({ type: "category", labels: ["Team A"] });
    expect(chart.series.map((each) => [each.label, each.values])).toEqual([
      ["Model X", [3]],
      ["Model Y", [2]],
    ]);
  });

  it("says so when the rows have no trend", () => {
    const cube = cubeOf([{ ...row("a", []), hasSeries: false }]);
    const chart = usageChart({
      ...base,
      cube,
      kind: "lines",
      split: false,
      focus: new Set(),
    });
    expect(chart.series).toEqual([]);
    expect(chart.empty).toMatch(/No daily trend/);
  });
});

// ===

function row(label: string, series: number[]): CubeRow {
  return {
    key: label,
    label,
    total: series.reduce((sum, value) => sum + value, 0),
    series,
    hasSeries: true,
    extras: {},
    children: [],
  };
}

function cubeOf(rows: CubeRow[]): Cube {
  return {
    buckets: ["2026-12-01", "2026-12-02"],
    rows,
    splitKeys: [],
    extraCols: [],
    api: "GET /api/statistics/costs",
    isLoading: false,
    retry: () => {},
    total: rows.reduce((sum, each) => sum + each.total, 0),
  };
}
