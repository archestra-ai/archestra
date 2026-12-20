import { describe, expect, it } from "vitest";
import {
  DREAMER_TRIAGE_MAX_CHARS,
  dreamerActionableQuality,
  dreamerReviewOrder,
  dreamerReviewScore,
  dreamerTriageVerdict,
  exceedsChars,
  headChars,
} from "./dreamer-decisions";

describe("exceedsChars and headChars", () => {
  it("count code points, not UTF-16 units", () => {
    const astral = "😀".repeat(10);
    expect(astral.length).toBe(20);
    expect(exceedsChars(astral, 10)).toBe(false);
    expect(exceedsChars(astral, 9)).toBe(true);
    expect(headChars(astral, 3)).toBe("😀😀😀");
  });

  it("allow a rendered piece of exactly the triage limit", () => {
    const text = "ł".repeat(DREAMER_TRIAGE_MAX_CHARS);
    expect(exceedsChars(text, DREAMER_TRIAGE_MAX_CHARS)).toBe(false);
    expect(exceedsChars(`${text}x`, DREAMER_TRIAGE_MAX_CHARS)).toBe(true);
  });
});

describe("dreamerTriageVerdict", () => {
  it.each([
    ["private wins over low signal", 0.01, 0.01, 0.5, "private"],
    ["both below the threshold", 0.24, 0.1, 0.49, "low_signal"],
    ["friction at the threshold", 0.25, 0.1, 0, "mine"],
    ["a chore alone", 0, 0.9, 0, "mine"],
  ] as const)("%s", (_name, friction, chore, sensitive, verdict) => {
    expect(dreamerTriageVerdict({ friction, chore, sensitive }, 0.25)).toBe(
      verdict,
    );
  });
});

describe("dreamerReviewScore", () => {
  const flags = {
    generic_platitude: 0,
    umbrella_or_bundled: 0,
    short_lived_or_trivial: 0,
    rewrites_unrelated_user_text: 0,
  };

  it("is the weight times the expected level over 4, times one minus the worst flag", () => {
    const actionableQuality = dreamerActionableQuality([0, 0, 0.25, 0.5, 0.25]);
    expect(actionableQuality).toBeCloseTo(0.75);
    expect(
      dreamerReviewScore({
        weight: 2,
        actionableQuality,
        flags: { ...flags, umbrella_or_bundled: 0.4, generic_platitude: 0.1 },
      }),
    ).toBeCloseTo(2 * 0.75 * 0.6);
  });

  it("is 0 for a sure flaw, whatever the quality", () => {
    expect(
      dreamerReviewScore({
        weight: 3,
        actionableQuality: 1,
        flags: { ...flags, rewrites_unrelated_user_text: 1 },
      }),
    ).toBe(0);
  });
});

describe("dreamerReviewOrder", () => {
  const item = (id: string, weight: number, reviewScore?: number) => ({
    id,
    supportPieces: 1,
    body: {
      weight,
      ...(reviewScore === undefined
        ? {}
        : { decision_score: { review_score: reviewScore } }),
    },
  });

  it("puts a proposal with no usable score last, and keeps the rest in order", () => {
    const sorted = [
      item("broken", Number.NaN),
      item("zero", 9, 0),
      item("weighed", 0.5),
      item("also-broken", Number.NaN),
    ].sort(dreamerReviewOrder);
    expect(sorted.map(({ id }) => id)).toEqual([
      "weighed",
      "zero",
      "also-broken",
      "broken",
    ]);
  });
});
