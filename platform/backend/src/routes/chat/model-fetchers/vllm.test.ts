import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import config from "@/config";
import { PLACEHOLDER_BEARER_TOKEN } from "./types";
import { fetchVllmModels } from "./vllm";

describe("fetchVllmModels", () => {
  const originalBaseUrl = config.llm.vllm.baseUrl;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    config.llm.vllm.baseUrl = "https://vllm.example.com/v1";
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: "llama-3" }] }), {
        status: 200,
      }),
    );
  });

  afterEach(() => {
    config.llm.vllm.baseUrl = originalBaseUrl;
    vi.restoreAllMocks();
  });

  function lastFetchCall() {
    const call = fetchSpy.mock.calls[0];
    if (!call) throw new Error("fetch was not called");
    return call;
  }

  test("sends bearer auth header by default", async () => {
    await fetchVllmModels("my-key");
    const [, init] = lastFetchCall();
    expect((init as RequestInit).headers).toEqual({
      Authorization: "Bearer my-key",
    });
  });

  test("merges per-key extraHeaders alongside bearer auth", async () => {
    await fetchVllmModels("my-key", null, {
      "kubeflow-userid": "user@example.com",
      "x-tenant-id": "acme",
    });
    const [, init] = lastFetchCall();
    expect((init as RequestInit).headers).toEqual({
      "kubeflow-userid": "user@example.com",
      "x-tenant-id": "acme",
      Authorization: "Bearer my-key",
    });
  });

  test("Authorization wins over a user-provided Authorization header", async () => {
    await fetchVllmModels("my-key", null, {
      Authorization: "Bearer attacker-token",
    });
    const [, init] = lastFetchCall();
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: "Bearer my-key",
    });
  });

  test("uses baseUrl override when provided", async () => {
    await fetchVllmModels("k", "https://custom.example.com/v1");
    const [url] = lastFetchCall();
    expect(url).toBe("https://custom.example.com/v1/models");
  });

  test("throws on non-2xx response with status code in message", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response("error: RBAC: access denied", { status: 403 }),
    );
    await expect(fetchVllmModels("k")).rejects.toThrow(
      "Failed to fetch vLLM models: 403",
    );
  });

  test("sends placeholder bearer token when no API key is present", async () => {
    await fetchVllmModels("");
    const [, init] = lastFetchCall();
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: PLACEHOLDER_BEARER_TOKEN,
    });
  });

  test("createdAt is undefined when created is missing", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ id: "m" }] }), { status: 200 }),
    );
    const models = await fetchVllmModels("k");
    expect(models[0].createdAt).toBeUndefined();
  });

  test("createdAt is undefined when created is 0", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ id: "m", created: 0 }] }), {
        status: 200,
      }),
    );
    const models = await fetchVllmModels("k");
    expect(models[0].createdAt).toBeUndefined();
  });

  test("reports the context window the server was launched with", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ data: [{ id: "m", max_model_len: 131072 }] }),
        { status: 200 },
      ),
    );
    const models = await fetchVllmModels("k");
    expect(models[0].capabilities?.contextLength).toBe(131072);
  });

  test("reports no capabilities when the server omits the field", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ id: "m" }] }), { status: 200 }),
    );
    const models = await fetchVllmModels("k");
    expect(models[0].capabilities).toBeUndefined();
  });

  test.each([
    ["a string", "131072"],
    ["a float", 4096.5],
    ["zero", 0],
    ["a negative", -1],
    ["null", null],
  ])("discards a context window reported as %s", async (_label, value) => {
    // The value lands in an integer column at the top of the priority chain,
    // where nothing downstream can correct it.
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ data: [{ id: "m", max_model_len: value }] }),
        { status: 200 },
      ),
    );
    const models = await fetchVllmModels("k");
    expect(models[0].capabilities).toBeUndefined();
  });

  test("marks models Fireworks lists as embedding models", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: [
            {
              id: "accounts/fireworks/models/qwen3-embedding-8b",
              kind: "EMBEDDING_MODEL",
              // Fireworks reports embedding models as chat-capable too.
              supports_chat: true,
            },
            {
              id: "accounts/fireworks/models/nomic-embed-text-v1p5",
              kind: "EMBEDDING_MODEL",
            },
            {
              id: "accounts/fireworks/models/bge-small-en-v1p5",
              kind: "EMBEDDING_MODEL",
            },
            {
              id: "accounts/fireworks/models/qwen3-embedding-chat-lookalike",
              kind: "HF_BASE_MODEL",
              supports_chat: true,
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const models = await fetchVllmModels("k");
    expect(models.map((model) => model.capabilities)).toEqual([
      {
        embeddingDimensions: 1024,
        inputModalities: ["text"],
        outputModalities: [],
        supportsToolCalling: false,
      },
      expect.objectContaining({ embeddingDimensions: 768 }),
      expect.objectContaining({ embeddingDimensions: 384 }),
      undefined,
    ]);
  });
});
