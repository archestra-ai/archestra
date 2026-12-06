import { describe, expect, test } from "vitest";
import { parseLayer, restorePlan, type StoredLayer } from "./pod-layers";

const chain = ["a", "b", "c", "d"].map((letter) => letter.repeat(64));
const layer = (count: number, parent: number, size = 10, head?: string) =>
  parseLayer(
    `${count}-${head ?? chain[count - 1]}-${parent}.layer`,
    size,
  ) as StoredLayer;

describe("restorePlan", () => {
  test("follows each layer from the one it was taken on", () => {
    const plan = restorePlan([layer(2, 1), layer(1, 0), layer(4, 2)], chain);
    expect(plan.map((entry) => entry.count)).toEqual([1, 2, 4]);
  });

  test("stops where a layer is missing", () => {
    expect(
      restorePlan([layer(1, 0), layer(3, 2)], chain).map((l) => l.count),
    ).toEqual([1]);
  });

  test("ignores layers of another history", () => {
    expect(
      restorePlan([layer(1, 0), layer(2, 1, 10, "f".repeat(64))], chain).map(
        (l) => l.count,
      ),
    ).toEqual([1]);
  });

  test("takes a later pod's layers, which start where its restore did", () => {
    // A pod restored to 1 lost its layer for 2, then a new pod restored to 1
    // and went on.
    const plan = restorePlan(
      [layer(1, 0), layer(3, 2), layer(2, 1), layer(4, 1)],
      chain,
    );
    expect(plan.map((l) => [l.parent, l.count])).toEqual([
      [0, 1],
      [1, 4],
    ]);
  });

  test("has nothing to restore without a first layer", () => {
    expect(restorePlan([layer(2, 1)], chain)).toEqual([]);
  });

  test("never goes past the log it is given", () => {
    expect(restorePlan([layer(1, 0)], chain.slice(0, 0))).toEqual([]);
  });
});

test("parseLayer refuses names it did not make", () => {
  expect(parseLayer("../1-x-0.layer", 1)).toBeNull();
  expect(parseLayer(`1-${"a".repeat(64)}-0.layer`, 5)).toMatchObject({
    count: 1,
    parent: 0,
    size: 5,
  });
});
