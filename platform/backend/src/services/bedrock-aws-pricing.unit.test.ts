import { describe, expect, test } from "vitest";
import { BEDROCK_EMBEDDING_MODELS } from "@/knowledge-base/embedding-clients/bedrock-models";
import awsPricesJson from "./bedrock-aws-prices.json";
import {
  AWS_PRICE_IDENTITY,
  listBedrockAwsPrices,
  resolveBedrockAwsPrices,
  resolveBedrockAwsRegionalPrices,
} from "./bedrock-aws-pricing";
import awsRegionalPricesJson from "./bedrock-aws-regional-prices.json";

const AWS_PRICES: Record<string, { in?: number; out?: number } | undefined> =
  awsPricesJson;

function resolve(modelId: string, underlyingModelName?: string) {
  return resolveBedrockAwsPrices({
    provider: "bedrock",
    modelId,
    underlyingModelName,
  });
}

describe("resolveBedrockAwsPrices", () => {
  test("prices a regional endpoint above the global one", () => {
    const regional = resolve("us.anthropic.claude-sonnet-4-5-20250929-v1:0");
    const global = resolve("global.anthropic.claude-sonnet-4-5-20250929-v1:0");

    // Bedrock charges a 10% premium for guaranteed regional routing; the
    // registry publishes one price and cannot express the difference.
    expect(global?.promptPricePerToken).toBe("0.000003");
    expect(global?.completionPricePerToken).toBe("0.000015");
    expect(regional?.promptPricePerToken).toBe("0.0000033");
    expect(regional?.completionPricePerToken).toBe("0.0000165");
  });

  test("reads Amazon's global-endpoint convention, not only Anthropic's", () => {
    // Anthropic marks the global SKU with a `_Global` usage-type suffix, but
    // Amazon's own Nova models use `-cross-region-global`. Reading one
    // convention alone pairs a regional input with a global output, a
    // combination AWS never charges.
    const regional = resolve("us.amazon.nova-2-lite-v1:0");
    const global = resolve("global.amazon.nova-2-lite-v1:0");

    expect(regional?.promptPricePerToken).toBe("3.3e-7");
    expect(regional?.completionPricePerToken).toBe("0.00000275");
    expect(global?.promptPricePerToken).toBe("3e-7");
    expect(global?.completionPricePerToken).toBe("0.0000025");
  });

  test("never prices a global endpoint above its regional counterpart", () => {
    // The global tier is the cheaper one wherever AWS publishes both. A
    // snapshot entry that inverts this has crossed two tiers.
    for (const [key, entry] of Object.entries(AWS_PRICES)) {
      if (!key.endsWith("|global")) continue;
      const regional = AWS_PRICES[key.slice(0, -"|global".length)];
      if (!regional) continue;
      expect(entry?.in ?? 0, key).toBeLessThanOrEqual(regional.in ?? 0);
      expect(entry?.out ?? 0, key).toBeLessThanOrEqual(regional.out ?? 0);
    }
  });

  test("prices a model the registry does not carry at all", () => {
    // Retired from models.dev, so this previously fell to the flat estimate.
    expect(resolve("us.anthropic.claude-3-sonnet-20240229-v1:0")).toEqual({
      promptPricePerToken: "0.000003",
      completionPricePerToken: "0.000015",
    });
  });

  test("keeps two Amazon generations that differ only by `-vN` distinct", () => {
    // `-v1`/`-v2` is part of an Amazon model's name, not a Bedrock revision:
    // these are different models priced five times apart.
    expect(resolve("amazon.titan-embed-text-v1")?.promptPricePerToken).toBe(
      "1e-7",
    );
    expect(resolve("amazon.titan-embed-text-v2:0")?.promptPricePerToken).toBe(
      "2e-8",
    );
  });

  test("bills no output tokens for a model AWS prices on input alone", () => {
    expect(resolve("amazon.titan-embed-text-v1")?.completionPricePerToken).toBe(
      "0",
    );
  });

  test("prices the Cohere and Titan multimodal embedding models", () => {
    // AWS prices these per input token only: Cohere Embed v3 at $0.10/M,
    // Embed v4 text at $0.12/M, Titan Multimodal G1 text at $0.80/M.
    expect(resolve("cohere.embed-english-v3")).toEqual({
      promptPricePerToken: "1e-7",
      completionPricePerToken: "0",
    });
    expect(resolve("cohere.embed-multilingual-v3")).toEqual({
      promptPricePerToken: "1e-7",
      completionPricePerToken: "0",
    });
    expect(resolve("amazon.titan-embed-image-v1")).toEqual({
      promptPricePerToken: "8e-7",
      completionPricePerToken: "0",
    });
    for (const modelId of [
      "cohere.embed-v4:0",
      "us.cohere.embed-v4:0",
      "eu.cohere.embed-v4:0",
      "global.cohere.embed-v4:0",
    ]) {
      expect(resolve(modelId), modelId).toEqual({
        promptPricePerToken: "1.2e-7",
        completionPricePerToken: "0",
      });
    }
  });

  test("prices every embedding model the Bedrock embedding client supports", () => {
    // These are offered in the Knowledge embedding picker; an unpriced one
    // falls to the fabricated default estimate and inflates indexing cost.
    for (const model of BEDROCK_EMBEDDING_MODELS) {
      expect(resolve(model.modelId), model.modelId).not.toBeNull();
    }
  });

  test("selects the standard on-demand tier, not batch or flex", () => {
    // Nova Premier also publishes flex at $1.25/M and batch at $1.25/M.
    expect(resolve("us.amazon.nova-premier-v1:0")).toEqual({
      promptPricePerToken: "0.0000025",
      completionPricePerToken: "0.0000125",
    });
  });

  test("normalizes a price published per 1K tokens", () => {
    // Non-Anthropic listings are published per 1K; Llama 3.2 90B is $0.00072/1K.
    expect(resolve("us.meta.llama3-2-90b-instruct-v1:0")).toEqual({
      promptPricePerToken: "7.2e-7",
      completionPricePerToken: "7.2e-7",
    });
  });

  test("resolves an application inference profile through its foundation model", () => {
    // An application profile's own id encodes nothing about the model.
    const prices = resolve(
      "hq8s2mfl9k1r",
      "anthropic.claude-sonnet-4-5-20250929-v1:0",
    );

    expect(prices?.promptPricePerToken).toBe("0.0000033");
  });

  test("returns null for a model AWS does not price", () => {
    expect(resolve("cohere.rerank-v3-5:0")).toBeNull();
    expect(resolve("us.made.up-model-v1:0")).toBeNull();
  });

  test("returns null for a provider other than bedrock", () => {
    expect(
      resolveBedrockAwsPrices({
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
      }),
    ).toBeNull();
  });

  test("does not price a model AWS omits by falling back to a generic entry", () => {
    // AWS lists no Opus 4.7/4.8/5, Sonnet 5 or Fable 5. Their names share a
    // prefix with the legacy "Claude" and "Claude Opus 4" listings, whose prices
    // are three to four times wrong for them, so each must resolve to nothing
    // and let the registry price it.
    for (const modelId of [
      "us.anthropic.claude-opus-4-8",
      "us.anthropic.claude-opus-4-7",
      "us.anthropic.claude-opus-5",
      "us.anthropic.claude-sonnet-5",
      "us.anthropic.claude-fable-5",
    ]) {
      expect(resolve(modelId)).toBeNull();
    }
  });

  test("every mapped identity is priced, and none is a bare family name", () => {
    // A generic listing such as "Claude" or "Claude Opus 4" prices a whole
    // family at one legacy rate; mapping a specific model onto one is the
    // failure this guards.
    const GENERIC = new Set(["Claude", "Claude Opus 4", "Amazon Bedrock"]);
    for (const [modelId, identity] of Object.entries(AWS_PRICE_IDENTITY)) {
      expect(GENERIC.has(identity)).toBe(false);
      // The identity is transcribed from AWS by hand, so a typo — or a listing
      // AWS renames on a later refresh — resolves to nothing and drops the
      // model onto the fabricated estimate without failing anything else.
      expect(resolve(modelId)).not.toBeNull();
    }
  });
});

describe("resolveBedrockAwsRegionalPrices", () => {
  function resolveIn(region: string, modelId: string, underlying?: string) {
    return resolveBedrockAwsRegionalPrices({
      modelId,
      underlyingModelName: underlying,
      region,
    });
  }

  test("prices one id differently per region, with its cache rates", () => {
    expect(resolveIn("eu-central-1", "eu.amazon.nova-2-lite-v1:0")).toEqual({
      promptPricePerToken: "4.29e-7",
      completionPricePerToken: "0.000003597",
      cacheReadPricePerToken: "1.0725e-7",
      cacheWritePricePerToken: "0",
    });
    expect(resolveIn("eu-north-1", "eu.amazon.nova-2-lite-v1:0")).toMatchObject(
      {
        promptPricePerToken: "3.63e-7",
        completionPricePerToken: "0.000002992",
      },
    );
  });

  test("resolves the profiles of a single-country geography", () => {
    expect(
      resolveIn(
        "ap-northeast-1",
        "jp.anthropic.claude-sonnet-4-5-20250929-v1:0",
      )?.promptPricePerToken,
    ).toBe("0.0000033");
  });

  test("resolves an application inference profile through its foundation model", () => {
    expect(
      resolveIn("eu-central-1", "hq8s2mfl9k1r", "openai.gpt-oss-120b-1:0"),
    ).toMatchObject({
      promptPricePerToken: "2e-7",
      completionPricePerToken: "7.9e-7",
    });
  });

  test("never answers for a tier or a region AWS does not price", () => {
    // Nova Lite has no global endpoint, so its regional rate is not the answer.
    expect(
      resolveIn("eu-central-1", "eu.amazon.nova-lite-v1:0"),
    ).not.toBeNull();
    expect(
      resolveIn("eu-central-1", "global.amazon.nova-lite-v1:0"),
    ).toBeNull();
    // us-east-1 keeps its own snapshot, which ranks below the registry.
    expect(resolveIn("us-east-1", "amazon.nova-lite-v1:0")).toBeNull();
    expect(resolveIn("xx-made-up-1", "amazon.nova-lite-v1:0")).toBeNull();
  });

  test("the snapshot names known models, both token rates, and no inverted tier", () => {
    const identities = new Set(Object.values(AWS_PRICE_IDENTITY));
    const regions: Record<
      string,
      Record<string, { in: number; out?: number } | undefined>
    > = awsRegionalPricesJson;
    for (const [region, prices] of Object.entries(regions)) {
      for (const [key, entry] of Object.entries(prices)) {
        const label = `${region} ${key}`;
        const identity = key.replace(/\|global$/, "");
        expect(identities.has(identity), label).toBe(true);
        // Only an embedding model bills no output; anywhere else a missing rate
        // would price completions as free.
        if (!/embed/i.test(identity)) {
          expect(entry?.out, label).toBeGreaterThan(0);
        }
        const regional = prices[identity];
        if (key.endsWith("|global") && regional) {
          expect(entry?.in, label).toBeLessThanOrEqual(regional.in);
          expect(entry?.out ?? 0, label).toBeLessThanOrEqual(regional.out ?? 0);
        }
      }
    }
  });

  test("lists the rates of every region, so a stored regional price is attributable", () => {
    const prompts = listBedrockAwsPrices({
      provider: "bedrock",
      modelId: "openai.gpt-oss-120b-1:0",
    }).map((prices) => prices.promptPricePerToken);
    expect(prompts).toEqual(expect.arrayContaining(["1.5e-7", "2e-7"]));
  });
});
