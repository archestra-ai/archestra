import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import config from "@/config";
import { fetchOllamaModels, fetchOllamaNativeModels } from "./ollama";
import { PLACEHOLDER_BEARER_TOKEN } from "./types";

/**
 * The fetcher issues one GET `/v1/models` list call plus one POST `/api/show`
 * per model. Tests dispatch a fresh Response per call by URL so bodies are never
 * re-read, and default `/api/show` to a 404 unless a test provides a handler.
 */
describe("fetchOllamaModels", () => {
  const originalBaseUrl = config.llm.ollama.baseUrl;
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let listBody: unknown;
  let showByModel: Record<string, { status?: number; body?: unknown }>;

  beforeEach(() => {
    config.llm.ollama.baseUrl = "https://ollama.example.com/v1";
    listBody = { data: [{ id: "llama-3" }] };
    showByModel = {};
    fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : String(input);
        if (url.endsWith("/api/show")) {
          const model = JSON.parse(String(init?.body ?? "{}")).model as string;
          const show = showByModel[model];
          if (!show) return new Response("not found", { status: 404 });
          return new Response(JSON.stringify(show.body ?? {}), {
            status: show.status ?? 200,
          });
        }
        return new Response(JSON.stringify(listBody), { status: 200 });
      });
  });

  afterEach(() => {
    config.llm.ollama.baseUrl = originalBaseUrl;
    vi.restoreAllMocks();
  });

  function listCall() {
    const call = fetchSpy.mock.calls.find((c: unknown[]) =>
      String(c[0]).endsWith("/v1/models"),
    );
    if (!call) throw new Error("list fetch was not called");
    return call;
  }

  test("sends bearer auth header on the list call when an API key is present", async () => {
    await fetchOllamaModels("my-key");
    const [, init] = listCall();
    expect((init as RequestInit).headers).toEqual({
      Authorization: "Bearer my-key",
    });
  });

  test("sends placeholder bearer token when no API key is present", async () => {
    await fetchOllamaModels("");
    const [, init] = listCall();
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: PLACEHOLDER_BEARER_TOKEN,
    });
  });

  test("throws on non-2xx list response with status code in message", async () => {
    fetchSpy.mockImplementationOnce(
      async () => new Response("error: not found", { status: 404 }),
    );
    await expect(fetchOllamaModels("k")).rejects.toThrow(/404/);
  });

  test("classifies an embedding model authoritatively with its native dimension", async () => {
    listBody = { data: [{ id: "mxbai-embed-large" }] };
    showByModel["mxbai-embed-large"] = {
      body: {
        capabilities: ["embedding"],
        model_info: {
          "bert.embedding_length": 1024,
          "bert.context_length": 512,
        },
      },
    };
    const [model] = await fetchOllamaModels("k");
    expect(model.capabilities?.embeddingDimensions).toBe(1024);
    expect(model.capabilities?.contextLength).toBe(512);
  });

  test("reads the total parameter count from the GGUF metadata", async () => {
    listBody = { data: [{ id: "llama3" }] };
    showByModel.llama3 = {
      body: {
        capabilities: ["completion", "tools"],
        model_info: {
          "general.parameter_count": 8_030_261_248,
          "llama.context_length": 8192,
          // Architecture-scoped counts must not be mistaken for the total.
          "llama.block_count": 32,
        },
      },
    };
    const [model] = await fetchOllamaModels("k");
    expect(model.capabilities?.parameterCount).toBe(8_030_261_248);
  });

  test("classifies a generative model as non-embedding (null) and reads context length", async () => {
    listBody = { data: [{ id: "llama3" }] };
    showByModel.llama3 = {
      body: {
        capabilities: ["completion", "tools"],
        model_info: { "llama.context_length": 8192 },
      },
    };
    const [model] = await fetchOllamaModels("k");
    expect(model.capabilities?.embeddingDimensions).toBeNull();
    expect(model.capabilities?.contextLength).toBe(8192);
  });

  test("reads the thinking capability, so a reasoning depth can be offered", async () => {
    listBody = { data: [{ id: "qwen3" }] };
    showByModel.qwen3 = {
      body: {
        capabilities: ["completion", "tools", "thinking"],
        model_info: { "qwen3.context_length": 262144 },
      },
    };
    const [model] = await fetchOllamaModels("k");
    expect(model.capabilities?.supportsReasoningEffort).toBe(true);
  });

  test("reports false for a model this server says cannot think", async () => {
    // Ollama rejects `think` on such a model, so the false has to survive to
    // the row rather than being left unknown.
    listBody = { data: [{ id: "llama3" }] };
    showByModel.llama3 = { body: { capabilities: ["completion", "tools"] } };
    const [model] = await fetchOllamaModels("k");
    expect(model.capabilities?.supportsReasoningEffort).toBe(false);
  });

  test("leaves embeddingDimensions undefined when /api/show omits capabilities (older Ollama)", async () => {
    listBody = { data: [{ id: "legacy" }] };
    showByModel.legacy = {
      body: { model_info: { "llama.context_length": 4096 } },
    };
    const [model] = await fetchOllamaModels("k");
    expect(model.capabilities?.embeddingDimensions).toBeUndefined();
    expect(model.capabilities?.supportsReasoningEffort).toBeUndefined();
    expect(model.capabilities?.contextLength).toBe(4096);
  });

  test("degrades to no capabilities when /api/show fails", async () => {
    listBody = { data: [{ id: "llama3" }] };
    // No showByModel entry → default 404.
    const [model] = await fetchOllamaModels("k");
    expect(model.capabilities).toBeUndefined();
    expect(model.id).toBe("llama3");
  });

  test("parses default parameters, coalescing repeated keys and keeping quoted values as strings", async () => {
    listBody = { data: [{ id: "llama3" }] };
    showByModel.llama3 = {
      body: {
        capabilities: ["completion"],
        parameters: [
          "num_ctx                        4096",
          "temperature                    0.7",
          'stop                           "<|im_start|>"',
          'stop                           "<|im_end|>"',
          'stop                           "128"',
        ].join("\n"),
      },
    };
    const [model] = await fetchOllamaModels("k");
    expect(model.capabilities?.defaultParameters).toEqual({
      num_ctx: 4096,
      temperature: 0.7,
      stop: ["<|im_start|>", "<|im_end|>", "128"],
    });
  });
});

/**
 * The native fetcher shares `fetchOllamaModelsImpl` with the OpenAI-compatible
 * one; what differs is the provider tag and the default base URL, which is the
 * server ROOT (no `/v1`). Both endpoints still have to be derived correctly
 * from whichever form the base URL arrives in.
 */
describe("fetchOllamaNativeModels", () => {
  const originalNativeBaseUrl = config.llm["ollama-native"].baseUrl;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    config.llm["ollama-native"].baseUrl = "https://ollama.example.com";
    fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) => {
        const url = typeof input === "string" ? input : String(input);
        if (url.endsWith("/api/show")) {
          return new Response(
            JSON.stringify({ capabilities: ["completion"] }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ data: [{ id: "llama-3" }] }), {
          status: 200,
        });
      });
  });

  afterEach(() => {
    config.llm["ollama-native"].baseUrl = originalNativeBaseUrl;
    vi.restoreAllMocks();
  });

  function urls() {
    return fetchSpy.mock.calls.map((c: unknown[]) => String(c[0]));
  }

  test("derives /v1/models and /api/show from a root base URL", async () => {
    await fetchOllamaNativeModels("k");
    expect(urls()).toContain("https://ollama.example.com/v1/models");
    expect(urls()).toContain("https://ollama.example.com/api/show");
  });

  test("normalizes a base URL that still carries /v1", async () => {
    // Setting the native variable to a /v1 URL is the likeliest
    // misconfiguration; without normalization the list call would hit
    // `/v1/v1/models`.
    await fetchOllamaNativeModels("k", "https://override.example.com/v1");
    expect(urls()).toContain("https://override.example.com/v1/models");
    expect(urls()).toContain("https://override.example.com/api/show");
  });

  test("normalizes trailing slashes on an override", async () => {
    await fetchOllamaNativeModels("k", "https://override.example.com/v1///");
    expect(urls()).toContain("https://override.example.com/v1/models");
    expect(urls()).toContain("https://override.example.com/api/show");
  });
});
