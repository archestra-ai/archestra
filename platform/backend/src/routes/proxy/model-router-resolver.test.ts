import { ApiError } from "@archestra/shared";
import { describe, expect, test } from "vitest";
import { ModelModel } from "@/models";
import { resolveModelRoute } from "./model-router-resolver";

describe("model-router-resolver", () => {
  describe("resolveModelRoute", () => {
    test("resolves a provider-qualified text model", async () => {
      await createTextModel({
        provider: "anthropic",
        modelId: "claude-haiku-resolver-test",
      });

      const resolution = await resolveModelRoute({
        requestedModel: " anthropic:claude-haiku-resolver-test ",
      });

      expect(resolution).toEqual({
        provider: "anthropic",
        modelId: "claude-haiku-resolver-test",
        requestedModel: "anthropic:claude-haiku-resolver-test",
        // Single-surface provider: nothing for the router to choose between.
        supportedEndpoints: null,
      });
    });

    test("preserves colons inside the provider-specific model ID", async () => {
      await createTextModel({
        provider: "bedrock",
        modelId: "us.anthropic:claude-haiku-resolver-test",
      });

      await expect(
        resolveModelRoute({
          requestedModel: "bedrock:us.anthropic:claude-haiku-resolver-test",
        }),
      ).resolves.toMatchObject({
        provider: "bedrock",
        modelId: "us.anthropic:claude-haiku-resolver-test",
      });
    });

    test("rejects a provider not mapped to the Unified Model API virtual key", async () => {
      await createTextModel({
        provider: "anthropic",
        modelId: "claude-unmapped-resolver-test",
      });

      await expectApiError(
        resolveModelRoute({
          requestedModel: "anthropic:claude-unmapped-resolver-test",
          allowedProviders: new Set(["openai"]),
        }),
        {
          statusCode: 400,
          message:
            'Model "anthropic:claude-unmapped-resolver-test" is scoped to provider "anthropic", but the Unified Model API virtual key is not mapped to that provider.',
        },
      );
    });

    test("resolves an unqualified model when the key maps one provider", async () => {
      await createTextModel({
        provider: "openai",
        modelId: "known-resolver-test",
      });

      await expect(
        resolveModelRoute({
          requestedModel: "known-resolver-test",
          allowedProviders: new Set(["openai"]),
        }),
      ).resolves.toMatchObject({
        provider: "openai",
        modelId: "known-resolver-test",
        requestedModel: "known-resolver-test",
      });
    });

    test("returns 404 for ambiguous unqualified, unknown, and non-text models", async () => {
      await createTextModel({
        provider: "openai",
        modelId: "known-resolver-test",
      });
      await createModel({
        provider: "gemini",
        modelId: "image-only-resolver-test",
        inputModalities: ["text"],
        outputModalities: ["image"],
      });

      for (const requestedModel of [
        "known-resolver-test",
        "openai:missing-resolver-test",
        "gemini:image-only-resolver-test",
      ]) {
        await expectApiError(resolveModelRoute({ requestedModel }), {
          statusCode: 404,
          message: `Model "${requestedModel}" is not available. Use a provider-qualified model id such as "anthropic:claude-opus-4-6-20250918".`,
        });
      }
    });

    test("does not infer a provider when a key maps multiple providers", async () => {
      await createTextModel({
        provider: "openai",
        modelId: "shared-resolver-test",
      });
      await createTextModel({
        provider: "gemini",
        modelId: "shared-resolver-test",
      });

      await expectApiError(
        resolveModelRoute({
          requestedModel: "shared-resolver-test",
          allowedProviders: new Set(["openai", "gemini"]),
        }),
        {
          statusCode: 404,
          message:
            'Model "shared-resolver-test" is not available. Use a provider-qualified model id such as "anthropic:claude-opus-4-6-20250918".',
        },
      );
    });

    test("resolves embedding models only when embedding capability is requested", async () => {
      await createEmbeddingModel({
        provider: "openai",
        modelId: "text-embedding-resolver-test",
      });

      await expect(
        resolveModelRoute({
          requestedModel: "openai:text-embedding-resolver-test",
          capability: "embeddings",
        }),
      ).resolves.toMatchObject({
        provider: "openai",
        modelId: "text-embedding-resolver-test",
      });
      await expectApiError(
        resolveModelRoute({
          requestedModel: "openai:text-embedding-resolver-test",
        }),
        {
          statusCode: 404,
          message:
            'Model "openai:text-embedding-resolver-test" is not available. Use a provider-qualified model id such as "anthropic:claude-opus-4-6-20250918".',
        },
      );
    });
  });
});

async function expectApiError(
  promise: Promise<unknown>,
  expected: { statusCode: number; message: string },
) {
  try {
    await promise;
    throw new Error("Expected promise to reject with ApiError");
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).statusCode).toBe(expected.statusCode);
    expect((error as ApiError).message).toBe(expected.message);
  }
}

async function createTextModel(params: {
  provider: "anthropic" | "bedrock" | "gemini" | "openai";
  modelId: string;
}) {
  return await createModel({
    ...params,
    inputModalities: ["text"],
    outputModalities: ["text"],
  });
}

async function createEmbeddingModel(params: {
  provider: "openai";
  modelId: string;
}) {
  return await ModelModel.create({
    externalId: `${params.provider}/${params.modelId}`,
    provider: params.provider,
    modelId: params.modelId,
    inputModalities: ["text"],
    outputModalities: ["text"],
    embeddingDimensions: 1536,
    promptPricePerToken: "0.000001",
    completionPricePerToken: "0.000000",
    lastSyncedAt: new Date(),
  });
}

async function createModel(params: {
  provider: "anthropic" | "bedrock" | "gemini" | "openai";
  modelId: string;
  inputModalities: ["text"];
  outputModalities: ["image"] | ["text"];
}) {
  return await ModelModel.create({
    externalId: `${params.provider}/${params.modelId}`,
    provider: params.provider,
    modelId: params.modelId,
    inputModalities: params.inputModalities,
    outputModalities: params.outputModalities,
    promptPricePerToken: "0.000001",
    completionPricePerToken: "0.000002",
    lastSyncedAt: new Date(),
  });
}
