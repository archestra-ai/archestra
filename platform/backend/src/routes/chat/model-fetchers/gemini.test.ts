import type { GoogleGenAI } from "@google/genai";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { fetchGeminiModels, fetchGeminiModelsViaVertexAi } from "./gemini";

const mockFetch = vi.fn();
// The shared test setup restores the real fetch after every test, so
// re-apply the mock before each one.
vi.stubGlobal("fetch", mockFetch);
beforeEach(() => {
  vi.stubGlobal("fetch", mockFetch);
});

// Only the client constructors are faked: `resolveVertexLocation` and
// `isVertexModelReachable` stay real so the tests exercise the actual
// location-routing rules, driven by the config mutations below.
vi.mock("@/clients/gemini-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/clients/gemini-client")>()),
  createGoogleGenAIClient: vi.fn(),
  createVertexClientForLocation: vi.fn(),
}));

import { createVertexClientForLocation } from "@/clients/gemini-client";
import config from "@/config";

const mockCreateVertexClientForLocation = vi.mocked(
  createVertexClientForLocation,
);

describe("gemini model fetchers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockReset();
  });

  describe("fetchGeminiModels", () => {
    test("keeps the named Nano Banana release returned by the Gemini API", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          models: [
            {
              name: "models/gemini-nano-banana-2.1",
              displayName: "Nano Banana 2.1",
              supportedGenerationMethods: ["generateContent"],
            },
          ],
        }),
      });

      expect(await fetchGeminiModels("test-api-key")).toEqual([
        {
          id: "gemini-nano-banana-2.1",
          displayName: "Nano Banana 2.1",
          provider: "gemini",
        },
      ]);
    });
    test("keeps usable Gemini-family chat + embedding models and drops the rest", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            models: [
              {
                name: "models/gemini-2.5-pro",
                displayName: "Gemini 2.5 Pro",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemini-2.5-flash-image",
                displayName: "Gemini 2.5 Flash Image",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemini-1.5-pro",
                displayName: "Gemini 1.5 Pro",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemini-2.5-flash-preview-tts",
                displayName: "Gemini 2.5 Flash TTS",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemma-3-27b-it",
                displayName: "Gemma 3 27B",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemma-2-9b-it",
                displayName: "Gemma 2 9B",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemini-embedding-001",
                displayName: "Gemini Embedding 001",
                supportedGenerationMethods: [
                  "embedContent",
                  "batchEmbedContents",
                ],
              },
              {
                name: "models/aqa",
                displayName: "AQA",
                supportedGenerationMethods: ["generateAnswer"],
              },
              {
                name: "models/learnlm-2.0-flash-experimental",
                displayName: "LearnLM 2.0 Flash",
                supportedGenerationMethods: ["generateContent"],
              },
            ],
          }),
      });

      const models = await fetchGeminiModels("test-api-key");

      expect(models).toEqual([
        {
          id: "gemini-2.5-pro",
          displayName: "Gemini 2.5 Pro",
          provider: "gemini",
        },
        {
          id: "gemini-2.5-flash-image",
          displayName: "Gemini 2.5 Flash Image",
          provider: "gemini",
        },
        {
          id: "gemma-3-27b-it",
          displayName: "Gemma 3 27B",
          provider: "gemini",
        },
        {
          id: "gemini-embedding-001",
          displayName: "Gemini Embedding 001",
          provider: "gemini",
        },
      ]);
    });

    test("includes embedding models that only advertise batchEmbedContents", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            models: [
              {
                name: "models/gemini-embedding-exp-03-07",
                displayName: "Gemini Embedding Experimental",
                supportedGenerationMethods: ["batchEmbedContents"],
              },
            ],
          }),
      });

      const models = await fetchGeminiModels("test-api-key");

      expect(models).toEqual([
        {
          id: "gemini-embedding-exp-03-07",
          displayName: "Gemini Embedding Experimental",
          provider: "gemini",
        },
      ]);
    });

    test("reads every catalog page, not only the first", async () => {
      const page = (name: string, nextPageToken?: string) => ({
        ok: true,
        json: () =>
          Promise.resolve({
            models: [
              {
                name: `models/${name}`,
                displayName: name,
                supportedGenerationMethods: ["generateContent"],
              },
            ],
            ...(nextPageToken ? { nextPageToken } : {}),
          }),
      });
      mockFetch
        .mockResolvedValueOnce(page("gemini-3.5-flash", "token-2"))
        .mockResolvedValueOnce(page("gemini-3.8-flash"));

      const models = await fetchGeminiModels("test-api-key");

      expect(models.map((model) => model.id)).toEqual([
        "gemini-3.5-flash",
        "gemini-3.8-flash",
      ]);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(String(mockFetch.mock.calls[0][0])).not.toContain("pageToken");
      expect(String(mockFetch.mock.calls[1][0])).toContain("pageToken=token-2");
    });

    test("stops when the catalog repeats a page token", async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            models: [
              {
                name: "models/gemini-3.5-flash",
                supportedGenerationMethods: ["generateContent"],
              },
            ],
            nextPageToken: "same-token",
          }),
      });

      await fetchGeminiModels("test-api-key");

      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    test("stops after the page limit when tokens never end", async () => {
      let page = 0;
      mockFetch.mockImplementation(async () => {
        page += 1;
        return {
          ok: true,
          json: () =>
            Promise.resolve({ models: [], nextPageToken: `token-${page}` }),
        };
      });

      await fetchGeminiModels("test-api-key");

      expect(mockFetch).toHaveBeenCalledTimes(20);
    });

    test("throws error on API failure", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 401,
        text: () => Promise.resolve("Invalid API key"),
      });

      await expect(fetchGeminiModels("invalid-key")).rejects.toThrow(
        "Failed to fetch Gemini models: 401",
      );
    });
  });

  describe("a keyless connection on Vertex AI", () => {
    test("lists its own project and location instead of the API-key catalog", async () => {
      config.llm.gemini.vertexAi.enabled = true;
      config.llm.gemini.vertexAi.project = "deployment-project";
      config.llm.gemini.vertexAi.location = "us-central1";
      config.llm.gemini.vertexAi.allowGlobalEndpoint = false;
      const pager = {
        async *[Symbol.asyncIterator]() {
          yield {
            name: "publishers/google/models/gemini-2.5-flash",
            displayName: "Gemini 2.5 Flash",
          };
          yield {
            name: "publishers/google/models/gemini-embedding-001",
            displayName: "Gemini Embedding 001",
          };
        },
      };
      mockCreateVertexClientForLocation.mockReturnValue({
        models: {
          list: vi.fn().mockResolvedValue(pager),
          get: vi.fn().mockRejectedValue(new Error("Not found")),
          countTokens: vi.fn().mockResolvedValue({ totalTokens: 1 }),
        },
      } as unknown as GoogleGenAI);
      const vertexAiSettings = {
        project: "second-project",
        location: "europe-west4",
        workloadIdentityProvider:
          "projects/123456789/locations/global/workloadIdentityPools/aks-pool/providers/aks-provider",
      };

      const models = await fetchGeminiModels("", null, null, {
        vertexAiSettings,
      });

      expect(models.map((model) => model.id)).toEqual([
        "gemini-2.5-flash",
        "gemini-embedding-001",
      ]);
      expect(mockFetch).not.toHaveBeenCalled();
      // Every client — the listing and each probe — is the connection's.
      expect(mockCreateVertexClientForLocation).toHaveBeenCalled();
      for (const call of mockCreateVertexClientForLocation.mock.calls) {
        expect(call[0]).toBe("europe-west4");
        expect(call[4]).toBe(vertexAiSettings);
      }
    });
  });

  describe("fetchGeminiModelsViaVertexAi", () => {
    beforeEach(() => {
      // These tests are about catalog assembly, not location routing, so every
      // model stays reachable. The nested suite below sets its own values.
      config.llm.gemini.vertexAi.location = "us-central1";
      config.llm.gemini.vertexAi.allowGlobalEndpoint = true;
    });

    test("fetches Gemini catalog entries using Vertex AI SDK format", async () => {
      const mockModels = [
        {
          name: "publishers/google/models/gemini-2.5-pro",
          version: "default",
          tunedModelInfo: {},
        },
        {
          name: "publishers/google/models/gemini-2.5-flash",
          version: "default",
          tunedModelInfo: {},
        },
        {
          name: "publishers/google/models/gemini-2.5-flash-image",
          displayName: "Gemini 2.5 Flash Image",
        },
        {
          name: "publishers/google/models/gemini-embedding-001",
          version: "default",
          tunedModelInfo: {},
        },
        {
          name: "publishers/google/models/gemma-3-27b-it",
          version: "default",
          tunedModelInfo: {},
        },
        {
          name: "publishers/google/models/gemini-1.5-pro-002",
          version: "002",
          tunedModelInfo: {},
        },
        {
          name: "publishers/google/models/imageclassification-efficientnet",
          version: "001",
          tunedModelInfo: {},
        },
      ];

      const mockPager = {
        [Symbol.asyncIterator]: async function* () {
          for (const model of mockModels) {
            yield model;
          }
        },
      };

      const mockClient = {
        models: {
          list: vi.fn().mockResolvedValue(mockPager),
          get: vi.fn(async ({ model }: { model: string }) => {
            // The KB-supported Vertex multimodal embedding models are probed
            // by id — the Gemini catalog filter drops their unbranded ids.
            if (model === "multimodalembedding@001") {
              return {
                name: "publishers/google/models/multimodalembedding@001",
                displayName: "Multimodal Embedding",
              };
            }
            throw new Error("Not found");
          }),
          countTokens: vi.fn().mockResolvedValue({ totalTokens: 1 }),
        },
      } as unknown as GoogleGenAI;

      mockCreateVertexClientForLocation.mockReturnValue(mockClient);

      const models = await fetchGeminiModelsViaVertexAi();

      expect(models).toEqual([
        {
          id: "gemini-2.5-pro",
          displayName: "Gemini 2.5 Pro",
          provider: "gemini",
        },
        {
          id: "gemini-2.5-flash",
          displayName: "Gemini 2.5 Flash",
          provider: "gemini",
        },
        {
          id: "gemini-2.5-flash-image",
          displayName: "Gemini 2.5 Flash Image",
          provider: "gemini",
        },
        {
          id: "gemini-embedding-001",
          displayName: "Gemini Embedding 001",
          provider: "gemini",
        },
        {
          id: "gemma-3-27b-it",
          displayName: "Gemma 3 27b It",
          provider: "gemini",
        },
        {
          id: "multimodalembedding@001",
          displayName: "Multimodal Embedding",
          provider: "gemini",
        },
      ]);
      expect(mockClient.models.get).toHaveBeenCalledWith({
        model: "multimodalembedding@001",
      });
    });

    test("falls back to probing known Gemini model IDs when list is incomplete", async () => {
      const mockPager = {
        [Symbol.asyncIterator]: async function* () {
          yield {
            name: "publishers/google/models/text-embedding-005",
            version: "default",
            tunedModelInfo: {},
          };
        },
      };

      const mockGet = vi.fn(async ({ model }: { model: string }) => {
        if (model === "gemini-embedding-001") {
          return {
            name: "publishers/google/models/gemini-embedding-001",
            displayName: "Gemini Embedding 001",
          };
        }

        if (model === "gemini-embedding-2") {
          return {
            name: "publishers/google/models/gemini-embedding-2",
            displayName: "Gemini Embedding 2",
          };
        }

        if (model === "gemini-3.8-flash") {
          return {
            name: "publishers/google/models/gemini-3.8-flash",
            displayName: "Gemini 3.8 Flash",
          };
        }

        if (model === "gemini-3.5-flash") {
          return {
            name: "publishers/google/models/gemini-3.5-flash",
            displayName: "Gemini 3.5 Flash",
          };
        }

        throw new Error("Not found");
      });

      const mockClient = {
        models: {
          list: vi.fn().mockResolvedValue(mockPager),
          get: mockGet,
          countTokens: vi.fn().mockResolvedValue({ totalTokens: 1 }),
        },
      } as unknown as GoogleGenAI;

      mockCreateVertexClientForLocation.mockReturnValue(mockClient);

      const models = await fetchGeminiModelsViaVertexAi();

      expect(models).toEqual([
        {
          id: "gemini-embedding-001",
          displayName: "Gemini Embedding 001",
          provider: "gemini",
        },
        {
          id: "gemini-embedding-2",
          displayName: "Gemini Embedding 2",
          provider: "gemini",
        },
        {
          id: "gemini-3.8-flash",
          displayName: "Gemini 3.8 Flash",
          provider: "gemini",
        },
        {
          id: "gemini-3.5-flash",
          displayName: "Gemini 3.5 Flash",
          provider: "gemini",
        },
      ]);
    });

    test("drops non-text Gemini from the list and merges usable fallback models", async () => {
      const mockPager = {
        [Symbol.asyncIterator]: async function* () {
          yield {
            name: "publishers/google/models/gemini-live-2.5-flash-native-audio",
            version: "default",
            tunedModelInfo: {},
          };
        },
      };

      const mockGet = vi.fn(async ({ model }: { model: string }) => {
        if (
          model === "gemini-embedding-001" ||
          model === "gemini-embedding-2" ||
          model === "gemini-3.8-flash" ||
          model === "gemini-3.5-flash" ||
          model === "gemini-3.5-flash-lite" ||
          model === "gemini-3.1-flash-lite"
        ) {
          return {
            name: `publishers/google/models/${model}`,
            displayName: null,
          };
        }

        throw new Error("Not found");
      });

      const mockClient = {
        models: {
          list: vi.fn().mockResolvedValue(mockPager),
          get: mockGet,
          countTokens: vi.fn().mockResolvedValue({ totalTokens: 1 }),
        },
      } as unknown as GoogleGenAI;

      mockCreateVertexClientForLocation.mockReturnValue(mockClient);

      const models = await fetchGeminiModelsViaVertexAi();

      // The live/audio model is filtered out entirely; only usable fallback
      // models remain.
      expect(models).toEqual([
        {
          id: "gemini-embedding-001",
          displayName: "Gemini Embedding 001",
          provider: "gemini",
        },
        {
          id: "gemini-embedding-2",
          displayName: "Gemini Embedding 2",
          provider: "gemini",
        },
        {
          id: "gemini-3.8-flash",
          displayName: "Gemini 3.8 Flash",
          provider: "gemini",
        },
        {
          id: "gemini-3.5-flash",
          displayName: "Gemini 3.5 Flash",
          provider: "gemini",
        },
        {
          id: "gemini-3.5-flash-lite",
          displayName: "Gemini 3.5 Flash Lite",
          provider: "gemini",
        },
        {
          id: "gemini-3.1-flash-lite",
          displayName: "Gemini 3.1 Flash Lite",
          provider: "gemini",
        },
      ]);
    });

    test("drops catalog models the project cannot invoke (404 access probe)", async () => {
      const mockPager = {
        [Symbol.asyncIterator]: async function* () {
          for (const id of [
            "gemini-2.5-pro",
            "gemini-3.1-pro-preview",
            "gemini-embedding-001",
          ]) {
            yield {
              name: `publishers/google/models/${id}`,
              version: "default",
              tunedModelInfo: {},
            };
          }
        },
      };

      const mockCountTokens = vi.fn(async ({ model }: { model: string }) => {
        if (model === "gemini-3.1-pro-preview") {
          // Gated preview: the catalog lists it, but the project is not
          // allowlisted, so inference-family calls 404.
          throw Object.assign(
            new Error(
              '{"error":{"code":404,"message":"Publisher Model was not found or your project does not have access to it.","status":"NOT_FOUND"}}',
            ),
            { status: 404 },
          );
        }
        if (model === "gemini-embedding-001") {
          // Accessible embedding models reject countTokens with a 400 while
          // still being fully usable — they must be kept.
          throw Object.assign(
            new Error(
              '{"error":{"code":400,"message":"Should provide instances for text model prediction.","status":"INVALID_ARGUMENT"}}',
            ),
            { status: 400 },
          );
        }
        return { totalTokens: 1 };
      });

      const mockClient = {
        models: {
          list: vi.fn().mockResolvedValue(mockPager),
          get: vi.fn(),
          countTokens: mockCountTokens,
        },
      } as unknown as GoogleGenAI;

      mockCreateVertexClientForLocation.mockReturnValue(mockClient);

      const models = await fetchGeminiModelsViaVertexAi();

      expect(models.map((model) => model.id)).toEqual([
        "gemini-2.5-pro",
        "gemini-embedding-001",
      ]);
    });

    test("keeps models when the access probe fails transiently (non-404)", async () => {
      const mockPager = {
        [Symbol.asyncIterator]: async function* () {
          yield {
            name: "publishers/google/models/gemini-2.5-pro",
            version: "default",
            tunedModelInfo: {},
          };
          yield {
            name: "publishers/google/models/gemini-2.5-flash",
            version: "default",
            tunedModelInfo: {},
          };
          yield {
            name: "publishers/google/models/gemini-embedding-001",
            version: "default",
            tunedModelInfo: {},
          };
        },
      };

      const mockClient = {
        models: {
          list: vi.fn().mockResolvedValue(mockPager),
          get: vi.fn(),
          countTokens: vi
            .fn()
            .mockRejectedValue(
              Object.assign(new Error("Resource exhausted"), { status: 429 }),
            ),
        },
      } as unknown as GoogleGenAI;

      mockCreateVertexClientForLocation.mockReturnValue(mockClient);

      const models = await fetchGeminiModelsViaVertexAi();

      // A rate-limited or otherwise transiently failing probe must not empty
      // the catalog.
      expect(models.map((model) => model.id)).toEqual([
        "gemini-2.5-pro",
        "gemini-2.5-flash",
        "gemini-embedding-001",
      ]);
    });

    describe("listing failures", () => {
      // Vertex AI answers every call this way when the project's billing is
      // suspended or the service account lost access.
      const denied = new Error(
        '{"error":{"code":403,"message":"Billing is disabled for this project","status":"PERMISSION_DENIED"}}',
      );

      test("fails instead of reporting an empty catalog when Vertex AI refuses every call", async () => {
        const client = {
          models: {
            list: vi.fn().mockRejectedValue(denied),
            get: vi.fn().mockRejectedValue(denied),
            countTokens: vi.fn().mockRejectedValue(denied),
          },
        } as unknown as GoogleGenAI;
        mockCreateVertexClientForLocation.mockReturnValue(client);

        // An empty list would unlink every Gemini model from the system key;
        // the error keeps the linked models until Vertex AI answers again.
        await expect(fetchGeminiModelsViaVertexAi()).rejects.toBe(denied);
      });

      test("fails when the catalog lists but the project refuses every model", async () => {
        // The publisher catalog answers any signed-in identity; only a call
        // into the project shows whether this identity may use it.
        const client = {
          models: {
            list: vi.fn().mockResolvedValue({
              [Symbol.asyncIterator]: async function* () {
                yield { name: "publishers/google/models/gemini-3.5-flash" };
                yield { name: "publishers/google/models/gemini-embedding-001" };
              },
            }),
            get: vi.fn().mockRejectedValue(new Error("Not found")),
            countTokens: vi.fn(async ({ model }: { model: string }) => {
              if (model === "gemini-embedding-001") {
                throw Object.assign(new Error("Bad request"), { status: 400 });
              }
              throw Object.assign(new Error("Permission denied"), {
                status: 403,
              });
            }),
          },
        } as unknown as GoogleGenAI;
        mockCreateVertexClientForLocation.mockReturnValue(client);

        await expect(fetchGeminiModelsViaVertexAi()).rejects.toThrow(
          "Permission denied",
        );
      });

      test("keeps the catalog of the location that still lists", async () => {
        const regionalClient = {
          models: {
            list: vi.fn().mockRejectedValue(denied),
            get: vi.fn().mockRejectedValue(new Error("Not found")),
            countTokens: vi.fn().mockResolvedValue({ totalTokens: 1 }),
          },
        } as unknown as GoogleGenAI;
        const globalClient = {
          models: {
            list: vi.fn().mockResolvedValue({
              [Symbol.asyncIterator]: async function* () {
                yield { name: "publishers/google/models/gemini-3.5-flash" };
              },
            }),
            get: vi.fn().mockRejectedValue(new Error("Not found")),
            countTokens: vi.fn().mockResolvedValue({ totalTokens: 1 }),
          },
        } as unknown as GoogleGenAI;
        mockCreateVertexClientForLocation.mockImplementation((location) =>
          location === "global" ? globalClient : regionalClient,
        );

        const models = await fetchGeminiModelsViaVertexAi();

        expect(models.map((model) => model.id)).toEqual(["gemini-3.5-flash"]);
      });

      test("keeps probed models when no location can be listed", async () => {
        const client = {
          models: {
            list: vi.fn().mockRejectedValue(denied),
            get: vi.fn(async ({ model }: { model: string }) => {
              if (model === "gemini-3.5-flash") {
                return { name: `publishers/google/models/${model}` };
              }
              throw new Error("Not found");
            }),
            countTokens: vi.fn().mockResolvedValue({ totalTokens: 1 }),
          },
        } as unknown as GoogleGenAI;
        mockCreateVertexClientForLocation.mockReturnValue(client);

        const models = await fetchGeminiModelsViaVertexAi();

        expect(models.map((model) => model.id)).toEqual(["gemini-3.5-flash"]);
      });
    });

    describe("global-only generations", () => {
      /** A Vertex client whose catalog is exactly `modelIds`. */
      function vertexClientListing(modelIds: string[]): GoogleGenAI {
        return {
          models: {
            list: vi.fn().mockResolvedValue({
              [Symbol.asyncIterator]: async function* () {
                for (const id of modelIds) {
                  yield {
                    name: `publishers/google/models/${id}`,
                    version: "default",
                    tunedModelInfo: {},
                  };
                }
              },
            }),
            get: vi.fn(),
            countTokens: vi.fn().mockResolvedValue({ totalTokens: 1 }),
          },
        } as unknown as GoogleGenAI;
      }

      beforeEach(() => {
        config.llm.gemini.vertexAi.location = "us-central1";
      });

      test("drops global-only models when the global endpoint is not allowed", async () => {
        config.llm.gemini.vertexAi.allowGlobalEndpoint = false;

        // The regional Model Garden catalog lists the newer generations even
        // though a regional host 404s on them, which is the trap here.
        const client = vertexClientListing([
          "gemini-2.5-pro",
          "gemini-3-flash-preview",
          "gemini-nano-banana-2.1",
          "gemini-3.5-flash",
          "gemini-embedding-001",
          "gemini-embedding-2",
        ]);
        mockCreateVertexClientForLocation.mockReturnValue(client);

        const models = await fetchGeminiModelsViaVertexAi();

        expect(models.map((model) => model.id)).toEqual([
          "gemini-2.5-pro",
          "gemini-embedding-001",
        ]);
        // Unreachable models are dropped before the probe, not by it: the
        // global endpoint is never contacted at all.
        expect(
          mockCreateVertexClientForLocation.mock.calls.map(
            ([location]) => location,
          ),
        ).not.toContain("global");
        expect(
          vi
            .mocked(client.models.countTokens)
            .mock.calls.map(([params]) => params.model),
        ).not.toContain("gemini-nano-banana-2.1");
      });

      test("serves each model from the location that has it when global is allowed", async () => {
        config.llm.gemini.vertexAi.allowGlobalEndpoint = true;

        // Neither catalog contains the other: Gemma MaaS and embedding-001 are
        // regional, the 3.x generations global.
        const regionalClient = vertexClientListing([
          "gemini-2.5-pro",
          "gemini-embedding-001",
          "gemma-4-26b-a4b-it-maas",
        ]);
        const globalClient = vertexClientListing([
          "gemini-2.5-pro",
          "gemini-3.5-flash",
          "gemini-embedding-2",
          "gemini-nano-banana-2.1",
        ]);
        mockCreateVertexClientForLocation.mockImplementation((location) =>
          location === "global" ? globalClient : regionalClient,
        );

        const models = await fetchGeminiModelsViaVertexAi();

        expect(models.map((model) => model.id).sort()).toEqual([
          "gemini-2.5-pro",
          "gemini-3.5-flash",
          "gemini-embedding-001",
          "gemini-embedding-2",
          "gemini-nano-banana-2.1",
          "gemma-4-26b-a4b-it-maas",
        ]);

        const probedAt = (client: GoogleGenAI) =>
          vi
            .mocked(client.models.countTokens)
            .mock.calls.map(([params]) => params.model)
            .sort();

        // Each model is probed at the location it would actually be routed to,
        // so the catalog cannot advertise a model the proxy would 404 on.
        expect(probedAt(globalClient)).toEqual([
          "gemini-3.5-flash",
          "gemini-embedding-2",
          "gemini-nano-banana-2.1",
        ]);
        expect(probedAt(regionalClient)).toEqual([
          "gemini-2.5-pro",
          "gemini-embedding-001",
          "gemma-4-26b-a4b-it-maas",
        ]);
      });
    });
  });
});
