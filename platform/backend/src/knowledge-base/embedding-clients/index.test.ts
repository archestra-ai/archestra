import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, test, vi } from "vitest";
import ModelModel from "@/models/model";
import { useMswServer } from "@/test/msw";
import {
  UnsupportedEmbeddingProviderError,
  UnusableEmbeddingResponseError,
} from "../errors";
import {
  AzureEmbeddingError,
  BedrockEmbeddingError,
  BedrockPartialEmbeddingError,
  callEmbedding,
  GeminiEmbeddingError,
  getEmbeddingClientAcceptedImageMimeTypes,
  getEmbeddingClientInputModalities,
  getEmbeddingRetryDelayMs,
  isRetryableEmbeddingError,
  OpenAIEmbeddingError,
} from "./index";

// The Vertex publisher-model gate follows Vertex AI mode; the tests flip it
// explicitly. Nothing in this file drives the Gemini client itself, so the
// SDK factory is an inert stub.
const mockIsVertexAiEnabled = vi.hoisted(() => vi.fn(() => false));
vi.mock("@/clients/gemini-client", () => ({
  createGoogleGenAIClient: vi.fn(),
}));
vi.mock("@/clients/gemini-vertex-ai", () => ({
  isVertexAiEnabled: mockIsVertexAiEnabled,
}));

beforeEach(() => {
  mockIsVertexAiEnabled.mockReturnValue(false);
});

describe("Bedrock multimodal embedding capability", () => {
  test("drives WebP and GIF for Titan and Cohere v3 after live endpoint verification", () => {
    for (const model of [
      "amazon.titan-embed-image-v1",
      "cohere.embed-english-v3",
      "cohere.embed-multilingual-v3",
    ]) {
      expect(getEmbeddingClientInputModalities("bedrock", model)).toEqual([
        "text",
        "image",
      ]);
      expect(
        getEmbeddingClientAcceptedImageMimeTypes("bedrock", model),
      ).toEqual(["image/jpeg", "image/png", "image/webp", "image/gif"]);
    }
  });
});

describe("Cohere direct embedding capability", () => {
  test("drives text and images for the table's multimodal models, with Cohere's image formats", () => {
    expect(getEmbeddingClientInputModalities("cohere", "embed-v4.0")).toEqual([
      "text",
      "image",
    ]);
    expect(
      getEmbeddingClientAcceptedImageMimeTypes("cohere", "embed-english-v3.0"),
    ).toEqual(["image/jpeg", "image/png", "image/webp", "image/gif"]);
  });

  test("degrades a Cohere model outside the table to text-only", () => {
    expect(
      getEmbeddingClientInputModalities("cohere", "embed-english-v2.0"),
    ).toEqual(["text"]);
    expect(
      getEmbeddingClientAcceptedImageMimeTypes("cohere", "embed-english-v2.0"),
    ).toBeNull();
  });
});

describe("Voyage embedding capability", () => {
  test("drives text and images only for the multimodal models", () => {
    expect(
      getEmbeddingClientInputModalities("voyage", "voyage-multimodal-3.5"),
    ).toEqual(["text", "image"]);
    expect(
      getEmbeddingClientAcceptedImageMimeTypes("voyage", "voyage-multimodal-3"),
    ).toEqual(["image/png", "image/jpeg", "image/webp", "image/gif"]);
  });

  test("keeps the text-only models text-only", () => {
    expect(getEmbeddingClientInputModalities("voyage", "voyage-4")).toEqual([
      "text",
    ]);
    expect(
      getEmbeddingClientAcceptedImageMimeTypes("voyage", "voyage-4"),
    ).toBeNull();
  });

  test("degrades a Voyage model outside the table to text-only", () => {
    expect(
      getEmbeddingClientInputModalities("voyage", "voyage-99-omni"),
    ).toEqual(["text"]);
    expect(
      getEmbeddingClientAcceptedImageMimeTypes("voyage", "voyage-99-omni"),
    ).toBeNull();
  });
});

describe("Gemini multimodal embedding capability", () => {
  test("enables the stable model with only its embedding image formats", () => {
    expect(
      getEmbeddingClientInputModalities("gemini", "gemini-embedding-2"),
    ).toBeNull();
    expect(
      getEmbeddingClientAcceptedImageMimeTypes(
        "gemini",
        "models/gemini-embedding-2",
      ),
    ).toEqual(["image/png", "image/jpeg"]);
  });

  test("degrades the retired preview model to text-only", () => {
    expect(
      getEmbeddingClientInputModalities("gemini", "gemini-embedding-2-preview"),
    ).toEqual(["text"]);
  });
});

describe("Vertex multimodal embedding capability", () => {
  test("drives text and images for multimodalembedding@001 in Vertex AI mode, with its documented formats", () => {
    mockIsVertexAiEnabled.mockReturnValue(true);
    expect(
      getEmbeddingClientInputModalities("gemini", "multimodalembedding@001"),
    ).toBeNull();
    expect(
      getEmbeddingClientAcceptedImageMimeTypes(
        "gemini",
        "multimodalembedding@001",
      ),
    ).toEqual([
      "image/png",
      "image/jpeg",
      "image/bmp",
      "image/gif",
      "image/webp",
    ]);
  });

  test("clamps multimodalembedding@001 to text-only outside Vertex AI mode — the model does not exist on the Gemini API", () => {
    mockIsVertexAiEnabled.mockReturnValue(false);
    expect(
      getEmbeddingClientInputModalities("gemini", "multimodalembedding@001"),
    ).toEqual(["text"]);
    expect(
      getEmbeddingClientAcceptedImageMimeTypes(
        "gemini",
        "multimodalembedding@001",
      ),
    ).toBeNull();
  });
});

// openai@6 requests base64 embeddings by default and decodes them client-side,
// so the wire payload must carry Float32Array bytes, not a JSON number array.
function encodeEmbedding(values: number[]): string {
  const floats = new Float32Array(values);
  return Buffer.from(
    floats.buffer,
    floats.byteOffset,
    floats.byteLength,
  ).toString("base64");
}

describe("callEmbedding dimensions handling", () => {
  const BASE_URL = "https://embed.example.com/v1";
  const captured: Array<{ dimensions?: number }> = [];
  // The dispatcher validates each vector's length against the configured
  // dimension, so the mock must return a correctly-sized vector.
  let mockEmbeddingLength = 2;
  useMswServer(
    http.post(`${BASE_URL}/embeddings`, async ({ request }) => {
      const body = (await request.json()) as { dimensions?: number };
      captured.push({ dimensions: body.dimensions });
      return HttpResponse.json({
        object: "list",
        data: [
          {
            object: "embedding",
            embedding: encodeEmbedding(
              new Array(mockEmbeddingLength).fill(0.1),
            ),
            index: 0,
          },
        ],
        model: "m",
        usage: { prompt_tokens: 1, total_tokens: 1 },
      });
    }),
  );

  test("drops the dimensions param for Ollama (fixed native dimension)", async () => {
    captured.length = 0;
    mockEmbeddingLength = 1024;
    await callEmbedding({
      inputs: ["hello"],
      model: "mxbai-embed-large",
      apiKey: "k",
      baseUrl: BASE_URL,
      dimensions: 1024,
      provider: "ollama",
    });
    expect(captured[0].dimensions).toBeUndefined();
  });

  test("forwards the dimensions param for OpenAI (Matryoshka truncation)", async () => {
    captured.length = 0;
    mockEmbeddingLength = 1536;
    await callEmbedding({
      inputs: ["hello"],
      model: "text-embedding-3-small",
      apiKey: "k",
      baseUrl: BASE_URL,
      dimensions: 1536,
      provider: "openai",
    });
    expect(captured[0].dimensions).toBe(1536);
  });
});

describe("callEmbedding dimensions on a vLLM-type key", () => {
  const BASE_URL = "https://vllm.example.com/v1";
  // One model per test: the adapter remembers, per process, which
  // endpoint/model pairs reject the parameter.
  let model = "";
  let testIndex = 0;
  let nativeLength = 4096;
  let rejectDimensions = false;
  let ignoreDimensions = false;
  const requested: Array<number | undefined> = [];
  useMswServer(
    http.post(`${BASE_URL}/embeddings`, async ({ request }) => {
      const body = (await request.json()) as { dimensions?: number };
      requested.push(body.dimensions);
      if (body.dimensions !== undefined && rejectDimensions) {
        return HttpResponse.json(
          { error: { message: "model is not resizable" } },
          { status: 400 },
        );
      }
      const length =
        body.dimensions !== undefined && !ignoreDimensions
          ? body.dimensions
          : nativeLength;
      return HttpResponse.json({
        object: "list",
        data: [
          {
            object: "embedding",
            embedding: encodeEmbedding(new Array(length).fill(0.1)),
            index: 0,
          },
        ],
        model: "m",
        usage: { prompt_tokens: 1, total_tokens: 1 },
      });
    }),
  );

  beforeEach(() => {
    testIndex++;
    model = `qwen3-embedding-8b-${testIndex}`;
    nativeLength = 4096;
    rejectDimensions = false;
    ignoreDimensions = false;
    requested.length = 0;
  });

  const embed = () =>
    callEmbedding({
      inputs: ["hello"],
      model,
      apiKey: "k",
      baseUrl: BASE_URL,
      dimensions: 1024,
      provider: "vllm",
    });

  test("asks a resizable model for the configured size", async () => {
    const response = await embed();
    expect(requested).toEqual([1024]);
    expect(response.data[0].embedding).toHaveLength(1024);
  });

  test("retries without the parameter when the server rejects it, then stops sending it", async () => {
    rejectDimensions = true;
    nativeLength = 1024;

    await embed();
    await embed();

    expect(requested).toEqual([1024, undefined, undefined]);
  });

  test("reports the server's rejection when the model cannot return the configured size", async () => {
    rejectDimensions = true;

    await expect(embed()).rejects.toThrow("model is not resizable");
  });

  test("rejects vectors of another size from a server that ignores the parameter", async () => {
    ignoreDimensions = true;

    await expect(embed()).rejects.toThrow(
      "expected 1024-dimension vectors but received 4096",
    );
  });
});

describe("OpenRouter embedding attribution", () => {
  const BASE_URL = "https://openrouter-embedding.example.com/v1";
  let capturedHeaders: Headers;
  useMswServer(
    http.post(`${BASE_URL}/embeddings`, ({ request }) => {
      capturedHeaders = request.headers;
      return HttpResponse.json({
        object: "list",
        data: [
          {
            object: "embedding",
            embedding: encodeEmbedding([0.1, 0.2]),
            index: 0,
          },
        ],
        model: "openai/text-embedding-3-small",
        usage: { prompt_tokens: 1, total_tokens: 1 },
      });
    }),
  );

  test("attributes direct embedding requests to Archestra", async () => {
    await callEmbedding({
      inputs: ["hello"],
      model: "openai/text-embedding-3-small",
      apiKey: "k",
      baseUrl: BASE_URL,
      provider: "openrouter",
    });

    expect(capturedHeaders.get("HTTP-Referer")).toBe("https://archestra.ai");
    expect(capturedHeaders.get("X-OpenRouter-Title")).toBe("Archestra");
    expect(capturedHeaders.get("X-OpenRouter-Categories")).toBe(
      "general-chat,personal-agent",
    );
    expect(capturedHeaders.get("X-Title")).toBe("Archestra");
  });
});

describe("callEmbedding response validation", () => {
  const BASE_URL = "https://embed-validate.example.com/v1";
  let responseBody: Record<string, unknown>;
  useMswServer(
    http.post(`${BASE_URL}/embeddings`, () => HttpResponse.json(responseBody)),
  );

  const call = (params?: { dimensions?: number; inputs?: string[] }) =>
    callEmbedding({
      inputs: params?.inputs ?? ["hi"],
      model: "text-embedding-3-small",
      apiKey: "k",
      baseUrl: BASE_URL,
      dimensions: params?.dimensions,
      provider: "openai",
    });

  const embeddingItem = (values: number[], index = 0) => ({
    object: "embedding",
    embedding: encodeEmbedding(values),
    index,
  });

  test("throws when the response has no embeddings array (the historic crash)", async () => {
    responseBody = {
      object: "list",
      model: "m",
      usage: { prompt_tokens: 1, total_tokens: 1 },
    };
    await expect(call()).rejects.toBeInstanceOf(UnusableEmbeddingResponseError);
  });

  test("throws when the embedding count does not match the inputs", async () => {
    responseBody = {
      object: "list",
      data: [embeddingItem([0.1, 0.2])],
      model: "m",
      usage: { prompt_tokens: 1, total_tokens: 1 },
    };
    await expect(call({ inputs: ["a", "b"] })).rejects.toBeInstanceOf(
      UnusableEmbeddingResponseError,
    );
  });

  test("throws when a vector's length differs from the configured dimension", async () => {
    responseBody = {
      object: "list",
      data: [embeddingItem([0.1, 0.2])],
      model: "m",
      usage: { prompt_tokens: 1, total_tokens: 1 },
    };
    await expect(call({ dimensions: 1536 })).rejects.toBeInstanceOf(
      UnusableEmbeddingResponseError,
    );
  });
});

describe("callEmbedding provider gating", () => {
  // Providers with no embedding path must be rejected, never sent to the
  // OpenAI-compatible client where they crash on a non-OpenAI response.
  test.each([
    "anthropic",
    "archestra",
    "cerebras",
    "deepseek",
    "groq",
    "perplexity",
    "xai",
    "minimax",
    "github-copilot",
    "microsoft-365-copilot",
  ] as const)(
    "rejects %s with UnsupportedEmbeddingProviderError",
    async (provider) => {
      await expect(
        callEmbedding({
          inputs: ["hi"],
          model: "some-model",
          apiKey: "k",
          provider,
        }),
      ).rejects.toBeInstanceOf(UnsupportedEmbeddingProviderError);
    },
  );
});

describe("isRetryableEmbeddingError", () => {
  test("returns true for retryable provider status codes", () => {
    expect(
      isRetryableEmbeddingError(new AzureEmbeddingError(429, "rate")),
    ).toBe(true);
    expect(
      isRetryableEmbeddingError(new GeminiEmbeddingError(429, "rate")),
    ).toBe(true);
    expect(
      isRetryableEmbeddingError(new OpenAIEmbeddingError(503, "server")),
    ).toBe(true);
    expect(
      isRetryableEmbeddingError(new BedrockEmbeddingError(503, "server")),
    ).toBe(true);
  });

  test("returns false for non-retryable provider status codes", () => {
    expect(isRetryableEmbeddingError(new AzureEmbeddingError(400, "bad"))).toBe(
      false,
    );
    expect(
      isRetryableEmbeddingError(new GeminiEmbeddingError(400, "bad")),
    ).toBe(false);
    expect(
      isRetryableEmbeddingError(new OpenAIEmbeddingError(404, "missing")),
    ).toBe(false);
    expect(
      isRetryableEmbeddingError(new BedrockEmbeddingError(400, "bad")),
    ).toBe(false);
  });

  test("does not repeat successful calls from a partial Bedrock fan-out", () => {
    expect(
      isRetryableEmbeddingError(
        new BedrockPartialEmbeddingError(
          [{ index: 0, embedding: [0.1] }],
          [{ index: 1, reason: new BedrockEmbeddingError(503, "server") }],
          1,
        ),
      ),
    ).toBe(false);
  });

  test("retries a total transient Bedrock fan-out failure", () => {
    expect(
      isRetryableEmbeddingError(
        new BedrockPartialEmbeddingError(
          [],
          [
            { index: 0, reason: new BedrockEmbeddingError(503, "server") },
            { index: 1, reason: new BedrockEmbeddingError(429, "throttle") },
          ],
          0,
        ),
      ),
    ).toBe(true);
  });

  test("returns true only for known retryable network error codes", () => {
    const timeout = Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    const reset = Object.assign(new Error("reset"), { code: "ECONNRESET" });
    const invalidArg = Object.assign(new Error("invalid"), {
      code: "ERR_INVALID_ARG_TYPE",
    });

    expect(isRetryableEmbeddingError(timeout)).toBe(true);
    expect(isRetryableEmbeddingError(reset)).toBe(true);
    expect(isRetryableEmbeddingError(invalidArg)).toBe(false);
  });
});

describe("getEmbeddingRetryDelayMs", () => {
  test("honors Azure retry-after delays", () => {
    expect(
      getEmbeddingRetryDelayMs(
        new AzureEmbeddingError(429, "rate limited", 60_000),
        1_000,
      ),
    ).toBe(60_000);
  });

  test("falls back when provider error has no retry-after delay", () => {
    expect(
      getEmbeddingRetryDelayMs(new OpenAIEmbeddingError(429, "rate"), 2_000),
    ).toBe(2_000);
  });
});

describe("callEmbedding availability", () => {
  const server = useMswServer();
  test("a Fireworks embedding alias cannot bypass its hidden canonical row", async () => {
    const canonical = "accounts/fireworks/models/embedding-fixture";
    const row = await ModelModel.create({
      provider: "vllm",
      modelId: canonical,
      externalId: `vllm/${canonical}`,
      inputModalities: ["text"],
      outputModalities: ["text"],
      ignored: true,
    });
    let calls = 0;
    server.use(
      http.post("https://api.fireworks.ai/inference/v1/embeddings", () => {
        calls++;
        return HttpResponse.json({
          data: [{ index: 0, embedding: [1, 2] }],
          usage: { prompt_tokens: 1, total_tokens: 1 },
        });
      }),
    );
    const call = () =>
      callEmbedding({
        provider: "vllm",
        model: "embedding-fixture",
        baseUrl: "https://api.fireworks.ai/inference/v1",
        apiKey: "synthetic",
        inputs: ["fixture"],
      });
    await expect(call()).rejects.toMatchObject({
      internalCode: "model_hidden",
    });
    expect(calls).toBe(0);
    await ModelModel.update(row.id, { ignored: false });
    await call();
    expect(calls).toBe(1);
  });

  test("checks current availability for document and query embedding calls", async () => {
    const row = await ModelModel.create({
      provider: "openai",
      modelId: "embedding-fixture",
      externalId: "openai/embedding-fixture",
      inputModalities: ["text"],
      outputModalities: ["text"],
    });
    let calls = 0;
    server.use(
      http.post("https://embedding.example.test/embeddings", () => {
        calls++;
        return HttpResponse.json({
          data: [{ index: 0, embedding: [1, 2] }],
          usage: { prompt_tokens: 1, total_tokens: 1 },
        });
      }),
    );
    const call = (
      purpose: "search_document" | "search_query",
      model = row.modelId,
    ) =>
      callEmbedding({
        provider: "openai",
        model,
        apiKey: "synthetic",
        baseUrl: "https://embedding.example.test",
        inputs: ["fixture"],
        purpose,
      });
    await call("search_document");
    await ModelModel.update(row.id, { ignored: true });
    for (const purpose of ["search_document", "search_query"] as const)
      await expect(call(purpose)).rejects.toMatchObject({
        internalCode: "model_hidden",
      });
    expect(calls).toBe(1);
    await ModelModel.update(row.id, { ignored: false });
    await call("search_query");
    await call("search_query", "uncatalogued-embedding");
    expect(calls).toBe(3);
  });
});
