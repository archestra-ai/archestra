import { describe, expect, test } from "vitest";
import {
  type BedrockCatalogModel,
  findBedrockCatalogDrift,
} from "./check-bedrock-catalog";

function model(
  modelId: string,
  input: string[],
  output: string[],
  extra: Partial<BedrockCatalogModel> = {},
): BedrockCatalogModel {
  return {
    modelId,
    inputModalities: input,
    outputModalities: output,
    inferenceTypesSupported: ["ON_DEMAND"],
    modelLifecycle: { status: "ACTIVE" },
    ...extra,
  };
}

describe("findBedrockCatalogDrift", () => {
  test("reports a speech-to-speech model no pattern hides from chat", () => {
    expect(
      findBedrockCatalogDrift([
        model("acme.voice-1", ["SPEECH"], ["SPEECH", "TEXT"]),
        // Already hidden by the sonic pattern.
        model("amazon.nova-2-sonic-v1:0", ["SPEECH"], ["SPEECH", "TEXT"]),
        // Speech in, text out answers Converse.
        model("mistral.voxtral-mini-3b-2507", ["SPEECH", "TEXT"], ["TEXT"]),
      ]).drift,
    ).toEqual([
      {
        modelId: "acme.voice-1",
        kind: "listed-as-chat",
        detail: expect.stringContaining("speech-to-speech"),
      },
    ]);
  });

  test("reports an embedding model that is neither supported nor excused", () => {
    expect(
      findBedrockCatalogDrift([
        model("acme.embed-1", ["TEXT"], ["EMBEDDING"]),
        model("amazon.titan-embed-text-v2:0", ["TEXT"], ["EMBEDDING"]),
        model("cohere.embed-v4:0", ["TEXT", "IMAGE"], ["EMBEDDING"], {
          inferenceTypesSupported: ["INFERENCE_PROFILE"],
        }),
        model("twelvelabs.marengo-embed-3-0-v1:0", ["VIDEO"], ["EMBEDDING"]),
      ]).drift,
    ).toEqual([
      {
        modelId: "acme.embed-1",
        kind: "unsupported-embedding",
        detail: expect.stringContaining("BEDROCK_EMBEDDING_MODELS"),
      },
    ]);
  });

  test("skips legacy and provisioned-only models", () => {
    expect(
      findBedrockCatalogDrift([
        model("acme.embed-old", ["TEXT"], ["EMBEDDING"], {
          modelLifecycle: { status: "LEGACY" },
        }),
        model("acme.embed-1:0:8k", ["TEXT"], ["EMBEDDING"], {
          inferenceTypesSupported: ["PROVISIONED"],
        }),
      ]),
    ).toEqual({ drift: [], modelCount: 0 });
  });
});
