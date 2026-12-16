import { describe, expect, test } from "vitest";
import {
  type CatalogModel,
  findGeminiCatalogDrift,
  formatDriftReport,
  needsRoutingProbe,
} from "./check-gemini-catalog";

const REGION = "us-central1";

function listed(
  modelId: string,
  probes: CatalogModel["probes"] = {},
  listedIn = ["global"],
): CatalogModel {
  return { modelId, listedIn, probes };
}

describe("findGeminiCatalogDrift", () => {
  test("reports a gemini- id no rule places", () => {
    expect(
      findGeminiCatalogDrift({
        models: [listed("gemini-omni-1.2-flash", {}, ["global", REGION])],
        region: REGION,
      }),
    ).toEqual([
      {
        modelId: "gemini-omni-1.2-flash",
        kind: "unrecognized",
        detail: expect.stringContaining("listed in global, us-central1"),
      },
    ]);
  });

  test("leaves deliberately excluded and other-family models alone", () => {
    expect(
      findGeminiCatalogDrift({
        models: [
          // Older generation, unsupported transports, retired embedding.
          listed("gemini-1.5-pro-002"),
          listed("gemini-2.5-flash-tts"),
          listed("gemini-live-2.5-flash-native-audio"),
          listed("gemini-3.5-transcribe-live"),
          listed("gemini-embedding-2-preview"),
          // Not Gemini at all.
          listed("imagen-4.0-generate-001"),
          listed("text-embedding-005"),
        ],
        region: REGION,
      }),
    ).toEqual([]);
  });

  test("recognizes named Nano Banana releases, including future ones", () => {
    expect(
      findGeminiCatalogDrift({
        models: [
          listed("gemini-nano-banana-2.1"),
          listed("gemini-nano-banana-3"),
        ],
        region: REGION,
      }),
    ).toEqual([]);

    // A release with no price yet is reported for pricing, not as unrecognized.
    expect(
      findGeminiCatalogDrift({
        models: [listed("gemini-nano-banana-4")],
        region: REGION,
      }).map(({ modelId, kind }) => ({ modelId, kind })),
    ).toEqual([
      { modelId: "gemini-nano-banana-4", kind: "unpriced-image-model" },
    ]);
  });

  test("reports a model routed to the region that only global serves", () => {
    expect(
      findGeminiCatalogDrift({
        models: [
          // A 2.x name the rules keep regional, 404 there and served globally.
          listed("gemini-2.9-flash", {
            [REGION]: "not-found",
            global: "served",
          }),
        ],
        region: REGION,
      }),
    ).toEqual([
      {
        modelId: "gemini-2.9-flash",
        kind: "routed-to-region",
        detail: expect.stringContaining("404 in us-central1"),
      },
    ]);
  });

  test("does not report routing it cannot confirm", () => {
    expect(
      findGeminiCatalogDrift({
        models: [
          // Served regionally: routing is right.
          listed("gemini-2.5-pro", { [REGION]: "served", global: "served" }),
          // 404 everywhere: the project has no access (allowlisted preview).
          listed("gemini-2.5-flash-preview-04-17", {
            [REGION]: "not-found",
            global: "not-found",
          }),
          // A throttled or failed probe is never drift.
          listed("gemini-2.5-flash", {
            [REGION]: "not-found",
            global: "unknown",
          }),
          listed("gemini-2.5-flash-lite", {
            [REGION]: "unknown",
            global: "served",
          }),
        ],
        region: REGION,
      }),
    ).toEqual([]);
  });

  test("reports an image model with no media price", () => {
    expect(
      findGeminiCatalogDrift({
        models: [
          listed("gemini-3.9-flash-image"),
          listed("gemini-3-pro-image"),
        ],
        region: REGION,
      }),
    ).toEqual([
      {
        modelId: "gemini-3.9-flash-image",
        kind: "unpriced-image-model",
        detail: expect.stringContaining("media-pricing.ts"),
      },
    ]);
  });
});

describe("needsRoutingProbe", () => {
  test.each([
    // Regionally routed Gemini models are the ones whose routing can be wrong.
    ["gemini-2.5-pro", true],
    ["gemini-embedding-001", true],
    // Already routed to global.
    ["gemini-3.5-flash", false],
    ["gemini-nano-banana-3", false],
    ["gemini-embedding-2", false],
    // Gemma MaaS is regional only; excluded and unknown models are not offered.
    ["gemma-4-26b-a4b-it-maas", false],
    ["gemini-2.5-flash-tts", false],
    ["gemini-omni-1.2-flash", false],
  ])("%s -> %s", (modelId, expected) => {
    expect(needsRoutingProbe(modelId)).toBe(expected);
  });
});

describe("formatDriftReport", () => {
  test("says so when everything matches", () => {
    expect(
      formatDriftReport({ drift: [], modelCount: 38, region: REGION }),
    ).toBe(
      "Gemini catalog check: the 38 models Vertex AI lists in global and us-central1 all match the rules.\n",
    );
  });

  test("tabulates each drifting model", () => {
    const report = formatDriftReport({
      drift: [
        {
          modelId: "gemini-omni-1.2-flash",
          kind: "unrecognized",
          detail: "no rule",
        },
      ],
      modelCount: 38,
      region: REGION,
    });
    expect(report).toContain("1 model(s) out of 38");
    expect(report).toContain(
      "| `gemini-omni-1.2-flash` | unrecognized | no rule |",
    );
  });
});
