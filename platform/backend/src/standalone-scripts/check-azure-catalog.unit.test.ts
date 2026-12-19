import { describe, expect, test } from "vitest";
import {
  type AzureCatalogEntry,
  findAzureCatalogDrift,
  formatAzureDriftReport,
} from "./check-azure-catalog";

const NOW = new Date("2026-12-18T00:00:00Z");

function entry(
  name: string,
  flags: string[],
  model: Partial<NonNullable<AzureCatalogEntry["model"]>> = {},
): AzureCatalogEntry {
  return {
    kind: "AIServices",
    model: {
      format: "OpenAI",
      name,
      version: "1",
      lifecycleStatus: "GenerallyAvailable",
      capabilities: Object.fromEntries(flags.map((flag) => [flag, "true"])),
      skus: [{ name: "GlobalStandard" }],
      ...model,
    },
  };
}

function drift(entries: AzureCatalogEntry[]) {
  return findAzureCatalogDrift({ entries, now: NOW }).drift;
}

describe("findAzureCatalogDrift", () => {
  test("reports names the rules type differently from their catalog flags", () => {
    expect(
      drift([
        // A future image family the name rules would type as text.
        entry("MAI-Canvas-1", ["imageGenerations"], { format: "Microsoft" }),
        // A chat family no rule names.
        entry("acme-chat-2", ["chatCompletion"], { format: "Acme" }),
      ]),
    ).toEqual([
      {
        modelId: "acme-chat-2",
        kind: "unrecognized",
        detail: expect.stringContaining("text model"),
      },
      {
        modelId: "MAI-Canvas-1",
        kind: "wrong-kind",
        detail: expect.stringContaining("types it as text"),
      },
    ]);
  });

  test("accepts the models the proxy serves today", () => {
    expect(
      drift([
        entry("gpt-5.4", ["chatCompletion", "responses"]),
        entry("whisper", ["audio", "audioTranscriptions", "audioTranslations"]),
        entry("tts", ["audio", "audioSpeech"]),
        entry("MAI-Image-2.6", ["imageGenerations", "imageEdits"], {
          format: "Microsoft",
        }),
        // Transcription models also flag `realtime`.
        entry("gpt-4o-transcribe", [
          "audio",
          "audioTranscriptions",
          "realtime",
        ]),
        // Some regions flag gpt-audio as plain chat; audio over chat serves it.
        entry("gpt-audio", ["chatCompletion"]),
        entry("gpt-realtime-translate", ["realtimeTranslation"]),
        entry("text-embedding-3-large", ["embeddings"]),
        entry("cohere-command-a", ["chatCompletion"], { format: "Cohere" }),
        entry("muse-spark-1.3", ["chatCompletion", "responses"]),
        entry("FLUX.2-pro", ["imageGenerations", "imageEdits"], {
          format: "Black Forest Labs",
        }),
      ]),
    ).toEqual([]);
  });

  test("skips retired, undeployable and deliberately untyped models", () => {
    expect(
      drift([
        entry("acme-old", ["chatCompletion"], {
          lifecycleStatus: "Deprecated",
        }),
        entry("acme-retiring", ["chatCompletion"], {
          deprecation: { inference: "2026-01-01T00:00:00Z" },
        }),
        entry("acme-no-sku", ["chatCompletion"], { skus: [] }),
        // Cohere rerank claims chatCompletion; it only reranks.
        entry("Cohere-rerank-v4.0-pro", ["chatCompletion"], {
          format: "Cohere",
        }),
        entry("Microsoft-Decision-1.1", ["decision"], { format: "Microsoft" }),
        entry("sora-3", ["videoGenerations"]),
      ]),
    ).toEqual([]);
  });

  test("merges a model's entries and reads flags from any current one", () => {
    expect(
      findAzureCatalogDrift({
        entries: [
          entry("tts", ["audio"]),
          { ...entry("tts", ["audioSpeech"]), kind: "OpenAI" },
        ],
        now: NOW,
      }),
    ).toEqual({ drift: [], modelCount: 1 });
  });

  test("formats a clean run and a drift table", () => {
    expect(
      formatAzureDriftReport({
        drift: [],
        modelCount: 3,
        regions: ["eastus2"],
      }),
    ).toContain("the 3 current models listed in eastus2 all match");
    expect(
      formatAzureDriftReport({
        drift: [{ modelId: "x", kind: "unrecognized", detail: "d" }],
        modelCount: 3,
        regions: ["eastus2", "swedencentral"],
      }),
    ).toContain("| `x` | unrecognized | d |");
  });
});
