/**
 * OpenAI Proxy Tests
 *
 * Tests for the unified OpenAI proxy routes covering:
 * - Streaming response format validation
 * - Cost tracking in database
 * - Interaction recording
 * - Interrupted stream handling
 * - HTTP proxy routing (UUID stripping)
 *
 * Current behavior notes:
 * - Streaming headers are written alongside SSE chunks sent through
 *   reply.raw.write(), so inject-based assertions focus on the body format.
 * - The adapter forwards only chunks with actual delta content.
 * - Interrupted streams may not record interactions before usage data arrives.
 */

import { createHash } from "node:crypto";
import { LLM_PROXY_OAUTH_SCOPE, SESSION_ID_HEADER } from "@archestra/shared";
import { eq } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";
import config from "@/config";
import db, { schema } from "@/database";
import {
  InteractionModel,
  LlmOauthClientModel,
  LlmProviderApiKeyModel,
  ModelModel,
  OAuthAccessTokenModel,
  OAuthClientModel,
  VirtualApiKeyModel,
} from "@/models";
import OrganizationModel from "@/models/organization";
import { encodeOpenAiCodexCredential } from "@/services/openai-codex-credentials";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { createOpenAiTestClient } from "@/test/llm-provider-stubs";
import { makePassthroughCredential } from "@/test/llm-proxy-credentials";
import { useMswServer } from "@/test/msw";
import { ApiError, type OpenAi } from "@/types";
import {
  openAiEmbeddingsAdapterFactory,
  openAiResponsesAdapterFactory,
  openaiAdapterFactory,
} from "../adapters";
import openAiProxyRoutes from "./openai";

function createOpenAiResponsesTestClient() {
  return {
    responses: {
      create: async (params: { stream?: boolean }) => {
        if (params.stream) {
          return {
            [Symbol.asyncIterator]: async function* () {
              yield {
                type: "response.created",
                response: {
                  id: "resp-test-openai",
                  object: "response",
                  created_at: Math.floor(Date.now() / 1000),
                  model: "gpt-4o",
                  status: "in_progress",
                  output: [],
                },
              };
              yield {
                type: "response.output_text.delta",
                delta: "Hello from Responses",
              };
              yield {
                type: "response.completed",
                response: {
                  id: "resp-test-openai",
                  object: "response",
                  created_at: Math.floor(Date.now() / 1000),
                  model: "gpt-4o",
                  status: "completed",
                  output: [
                    {
                      id: "msg-test-openai",
                      type: "message",
                      role: "assistant",
                      status: "completed",
                      content: [
                        {
                          type: "output_text",
                          text: "Hello from Responses",
                          annotations: [],
                        },
                      ],
                    },
                  ],
                  usage: {
                    input_tokens: 12,
                    output_tokens: 10,
                    total_tokens: 22,
                  },
                },
              };
            },
          };
        }

        return {
          id: "resp-test-openai",
          object: "response",
          created_at: Math.floor(Date.now() / 1000),
          model: "gpt-4o",
          status: "completed",
          output: [
            {
              id: "msg-test-openai",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [
                {
                  type: "output_text",
                  text: "Hello from Responses",
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: 12,
            output_tokens: 10,
            total_tokens: 22,
          },
        };
      },
    },
  };
}

function createOpenAiRouteTestApp() {
  const app = Fastify().withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) {
      return reply.status(error.statusCode).send({
        error: {
          message: error.message,
          type: error.type,
        },
      });
    }
    const message = error instanceof Error ? error.message : String(error);
    return reply.status(500).send({
      error: {
        message,
        type: "api_internal_server_error",
      },
    });
  });
  return app;
}

beforeEach(async () => {
  for (const modelId of ["gpt-4o", "gpt-4o-mini"]) {
    await ModelModel.create({
      externalId: `openai/${modelId}`,
      provider: "openai",
      modelId,
      inputModalities: ["text"],
      outputModalities: ["text"],
    });
  }
});

describe("OpenAI proxy reasoning effort", () => {
  const server = useMswServer();

  test("forwards max reasoning effort to the upstream provider", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);
    const agent = await makeAgent({ name: "Reasoning Effort Agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    await ModelModel.create({
      externalId: "openai/reasoning-model",
      provider: "openai",
      modelId: "reasoning-model",
      inputModalities: ["text"],
      outputModalities: ["text"],
    });
    let upstreamBody: unknown;
    server.use(
      http.post(
        "https://api.openai.com/v1/chat/completions",
        async ({ request }) => {
          upstreamBody = await request.json();
          return HttpResponse.json({
            id: "chatcmpl-reasoning",
            object: "chat.completion",
            created: 1700000000,
            model: "reasoning-model",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "Hello", refusal: null },
                finish_reason: "stop",
                logprobs: null,
              },
            ],
            usage: {
              prompt_tokens: 12,
              completion_tokens: 10,
              total_tokens: 22,
            },
          });
        },
      ),
    );

    try {
      const response = await app.inject({
        method: "POST",
        url: `/v1/openai/${agent.id}/chat/completions`,
        headers: {
          authorization: "Bearer test-key",
          "x-archestra-virtual-key": await makePassthroughCredential({
            organizationId: agent.organizationId,
            ownerId: owner.id,
          }),
        },
        payload: {
          model: "reasoning-model",
          messages: [{ role: "user", content: "Hello" }],
          reasoning_effort: "max",
        },
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(upstreamBody).toMatchObject({ reasoning_effort: "max" });
      expect(response.json().choices[0].message.content).toBe("Hello");
    } finally {
      await app.close();
    }
  });
});

describe("OpenAI-compatible upstreams", () => {
  const server = useMswServer();

  // Some OpenAI-compatible servers leave `created` out of a non-streaming
  // completion. The client still receives the completion, with a `created`
  // of its own.
  test("answers a completion that has no created time", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);
    const agent = await makeAgent({ name: "Compatible Upstream Agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    server.use(
      http.post("https://api.openai.com/v1/chat/completions", () =>
        HttpResponse.json({
          id: "chatcmpl-no-created",
          object: "chat.completion",
          model: "gpt-4o",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Hello", refusal: null },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        }),
      ),
    );

    try {
      const before = Math.floor(Date.now() / 1000);
      const response = await app.inject({
        method: "POST",
        url: `/v1/openai/${agent.id}/chat/completions`,
        headers: {
          authorization: "Bearer test-key",
          "x-archestra-virtual-key": await makePassthroughCredential({
            organizationId: agent.organizationId,
            ownerId: owner.id,
          }),
        },
        payload: {
          model: "gpt-4o",
          messages: [{ role: "user", content: "Hello" }],
        },
      });

      expect(response.statusCode, response.body).toBe(200);
      const body = response.json();
      expect(body.choices[0].message.content).toBe("Hello");
      expect(body.created).toBeGreaterThanOrEqual(before);
    } finally {
      await app.close();
    }
  });
});

describe("OpenAI proxy spoken replies", () => {
  const server = useMswServer();

  // A gpt-audio answer has no text content: its words are the transcript
  // under `audio`, beside the base64 WAV. The client receives both, and the
  // log row keeps both (the audio up to 2 MB) so the Logs page can play it.
  test("returns the audio to the client and logs it to play back", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);
    const agent = await makeAgent({ name: "Spoken Reply Agent" });
    // Logs keep media only when the organization turns it on.
    await OrganizationModel.patch(agent.organizationId, {
      keepMediaInLogs: true,
    });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const wav = "UklGRiQAAABXQVZF".repeat(64);
    server.use(
      http.post("https://api.openai.com/v1/chat/completions", () =>
        HttpResponse.json({
          id: "chatcmpl-audio",
          object: "chat.completion",
          created: 1700000000,
          model: "gpt-audio",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                refusal: null,
                audio: {
                  id: "audio_1",
                  data: wav,
                  expires_at: 1700003600,
                  transcript: "Hello from Archestra.",
                },
              },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
          usage: { prompt_tokens: 16, completion_tokens: 60, total_tokens: 76 },
        }),
      ),
    );

    try {
      const response = await app.inject({
        method: "POST",
        url: `/v1/openai/${agent.id}/chat/completions`,
        headers: {
          authorization: "Bearer test-key",
          "x-archestra-virtual-key": await makePassthroughCredential({
            organizationId: agent.organizationId,
            ownerId: owner.id,
          }),
        },
        payload: {
          model: "gpt-audio",
          modalities: ["text", "audio"],
          audio: { voice: "alloy", format: "wav" },
          messages: [{ role: "user", content: "Say hello." }],
        },
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().choices[0].message.audio.data).toBe(wav);

      const [row] = await InteractionModel.getAllInteractionsForProfile(
        agent.id,
      );
      const logged = (
        row.response as { choices: Array<{ message: { audio: unknown } }> }
      ).choices[0].message.audio;
      expect(logged).toEqual({
        id: "audio_1",
        data: wav,
        expires_at: 1700003600,
        transcript: "Hello from Archestra.",
      });
    } finally {
      await app.close();
    }
  });
});

describe("OpenAI proxy streaming", () => {
  let openAiStubOptions: { interruptAtChunk?: number };

  beforeEach(() => {
    openAiStubOptions = {};
    vi.spyOn(openaiAdapterFactory, "createClient").mockImplementation(
      () => createOpenAiTestClient(openAiStubOptions) as never,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("rejects an unauthenticated chat-completions request before creating a provider client", async ({
    makeAgent,
  }) => {
    const createClientSpy = vi.mocked(openaiAdapterFactory.createClient);
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);
    const agent = await makeAgent({ name: "OpenAI auth gate" });

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/chat/completions`,
      remoteAddress: "203.0.113.7",
      headers: {
        authorization: "",
        "content-type": "application/json",
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Hello!" }],
      },
    });

    expect({ statusCode: response.statusCode, body: response.body }).toEqual({
      statusCode: 401,
      body: expect.stringMatching(/Authentication required/i),
    });
    expect(createClientSpy).not.toHaveBeenCalled();
  });

  test("streaming response has SSE format", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);

    const agent = await makeAgent({ name: "Test Streaming Agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-key",
        "x-archestra-virtual-key": await makePassthroughCredential({
          organizationId: agent.organizationId,
          ownerId: owner.id,
        }),
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Hello!" }],
        stream: true,
      },
    });

    expect(response.statusCode, response.body).toBe(200);

    // The route uses reply.raw.write() which produces SSE format
    const body = response.body;
    expect(body).toContain("data: ");
    expect(body).toContain("data: [DONE]");
  });

  test("streaming response contains content chunks", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);

    const agent = await makeAgent({ name: "Test Streaming Agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-key",
        "x-archestra-virtual-key": await makePassthroughCredential({
          organizationId: agent.organizationId,
          ownerId: owner.id,
        }),
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Hello!" }],
        stream: true,
      },
    });

    expect(response.statusCode, response.body).toBe(200);

    //  adapter only emits chunks with actual content
    const chunks = response.body
      .split("\n")
      .filter(
        (line: string) => line.startsWith("data: ") && line !== "data: [DONE]",
      )
      .map((line: string) => JSON.parse(line.substring(6)));

    // Should have content chunks
    expect(chunks.length).toBeGreaterThan(0);

    // At least one chunk should have content
    const contentChunks = chunks.filter(
      (chunk: OpenAi.Types.ChatCompletionChunk) =>
        chunk.choices?.[0]?.delta?.content,
    );
    expect(contentChunks.length).toBeGreaterThan(0);
  });

  test("streaming response includes token usage in the SSE body", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);

    const agent = await makeAgent({ name: "Test Streaming Usage Agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-key",
        "x-archestra-virtual-key": await makePassthroughCredential({
          organizationId: agent.organizationId,
          ownerId: owner.id,
        }),
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Hello!" }],
        stream: true,
      },
    });

    expect(response.statusCode, response.body).toBe(200);

    // The provider sends usage in a trailing chunk; the proxy must carry it into the SSE the
    // client reads (otherwise streaming clients — and archestra-bench — see no token usage).
    const chunks = response.body
      .split("\n")
      .filter(
        (line: string) => line.startsWith("data: ") && line !== "data: [DONE]",
      )
      .map((line: string) => JSON.parse(line.substring(6)));
    const usageChunk = chunks.find(
      (chunk: OpenAi.Types.ChatCompletionChunk & { usage?: unknown }) =>
        chunk.usage,
    );
    expect(usageChunk?.usage).toMatchObject({
      prompt_tokens: 12,
      completion_tokens: 10,
      total_tokens: 22,
    });
  });
});

describe("OpenAI session-affinity header forwarding", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("forwards session-affinity headers, not credentials, upstream", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    let captured: Record<string, string> | undefined;
    vi.spyOn(openaiAdapterFactory, "createClient").mockImplementation(((
      _apiKey: string | undefined,
      options: unknown,
    ) => {
      captured = (options as { defaultHeaders?: Record<string, string> })
        ?.defaultHeaders;
      return createOpenAiTestClient() as never;
    }) as never);

    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);
    const agent = await makeAgent({ name: "Affinity Agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const virtualKey = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-key",
        "x-archestra-virtual-key": virtualKey,
        "x-claude-code-session-id": "cc-session-1",
        "x-session-affinity": "affinity-1",
      },
      payload: {
        model: "gpt-4o",
        messages: [{ role: "user", content: "Hello!" }],
        stream: false,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(captured).toEqual({
      "x-claude-code-session-id": "cc-session-1",
      "x-session-affinity": "affinity-1",
    });
  });
});

describe("OpenAI cost tracking", () => {
  beforeEach(() => {
    vi.spyOn(openaiAdapterFactory, "createClient").mockImplementation(
      () => createOpenAiTestClient() as never,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("stores cost and baselineCost in interaction", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);

    await ModelModel.upsert({
      externalId: "openai/gpt-4o",
      provider: "openai",
      modelId: "gpt-4o",
      inputModalities: null,
      outputModalities: null,
      customPricePerMillionInput: "2.50",
      customPricePerMillionOutput: "10.00",
      lastSyncedAt: new Date(),
    });

    const agent = await makeAgent({ name: "Test Cost Agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-key",
        "x-archestra-virtual-key": await makePassthroughCredential({
          organizationId: agent.organizationId,
          ownerId: owner.id,
        }),
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4o",
        messages: [{ role: "user", content: "Hello!" }],
        stream: false,
      },
    });

    expect(response.statusCode).toBe(200);

    const { InteractionModel } = await import("@/models");
    const interactions = await InteractionModel.getAllInteractionsForProfile(
      agent.id,
    );
    expect(interactions.length).toBeGreaterThan(0);

    const interaction = interactions[interactions.length - 1];
    expect(interaction.cost).toBeTruthy();
    expect(interaction.baselineCost).toBeTruthy();
    expect(typeof interaction.cost).toBe("string");
    expect(typeof interaction.baselineCost).toBe("string");
  });

  test("maps an upstream provider error to its status code and records the failed interaction", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    // An SDK error carrying the upstream HTTP status (e.g. a provider 429)
    // must reach the client with that status — not as a generic 500 — and the
    // failed call must land in LLM logs. Regression test for the proxy's
    // `return promise` (without await) letting rejections bypass its catch.
    vi.spyOn(openaiAdapterFactory, "createClient").mockImplementation(
      () =>
        ({
          chat: {
            completions: {
              create: async () => {
                throw Object.assign(
                  new Error(
                    "429 You've exceeded the rate limit, please slow down",
                  ),
                  { status: 429 },
                );
              },
            },
          },
        }) as never,
    );

    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);
    const agent = await makeAgent({ name: "Upstream Error Agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-key",
        "x-archestra-virtual-key": await makePassthroughCredential({
          organizationId: agent.organizationId,
          ownerId: owner.id,
        }),
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4o",
        messages: [{ role: "user", content: "Hello!" }],
        stream: false,
      },
    });

    expect(response.statusCode).toBe(429);
    expect(response.json().error.message).toContain("rate limit");

    // The failed call is persisted so it appears in LLM logs.
    const { InteractionModel } = await import("@/models");
    const interactions = await InteractionModel.getAllInteractionsForProfile(
      agent.id,
    );
    expect(interactions.length).toBeGreaterThan(0);
    expect(interactions[interactions.length - 1].response).toMatchObject({
      error: expect.stringContaining("rate limit"),
    });
  });

  test("creates embeddings through OpenAI proxy routes", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);

    await ModelModel.upsert({
      externalId: "openai/text-embedding-3-small",
      provider: "openai",
      modelId: "text-embedding-3-small",
      inputModalities: ["text"],
      outputModalities: ["text"],
      embeddingDimensions: 1536,
      customPricePerMillionInput: "0.02",
      customPricePerMillionOutput: "0.00",
      lastSyncedAt: new Date(),
    });
    const agent = await makeAgent({
      name: "Test Embedding Agent",
      agentType: "llm_proxy",
      isDefault: true,
    });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const passthroughToken = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });

    let capturedApiKey: string | undefined;
    vi.spyOn(openAiEmbeddingsAdapterFactory, "createClient").mockImplementation(
      (apiKey) => {
        capturedApiKey = apiKey;
        return createOpenAiTestClient() as never;
      },
    );

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/embeddings`,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-openai-key",
        "x-archestra-virtual-key": passthroughToken,
        "user-agent": "test-client",
      },
      payload: {
        model: "text-embedding-3-small",
        input: ["first", "second"],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      object: "list",
      model: "text-embedding-3-small",
      data: [
        { object: "embedding", index: 0 },
        { object: "embedding", index: 1 },
      ],
      usage: {
        prompt_tokens: 2,
        total_tokens: 2,
      },
    });
    expect(capturedApiKey).toBe("test-openai-key");

    const interactions = await InteractionModel.getAllInteractionsForProfile(
      agent.id,
    );
    const interaction = interactions[interactions.length - 1];
    expect(interaction).toMatchObject({
      type: "openai:embeddings",
      model: "text-embedding-3-small",
      inputTokens: 2,
      outputTokens: 0,
    });

    // The OpenAI SDK asks for base64 vectors unless the caller picks a format.
    const base64 = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/embeddings`,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-openai-key",
        "x-archestra-virtual-key": passthroughToken,
      },
      payload: {
        model: "text-embedding-3-small",
        input: ["first"],
        encoding_format: "base64",
      },
    });
    expect(base64.statusCode, base64.body).toBe(200);
    const vector = Buffer.from(base64.json().data[0].embedding, "base64");
    expect(vector).toHaveLength(12);
    expect(vector.readFloatLE(0)).toBeCloseTo(0.1);
  });

  test("accepts LLM OAuth client credentials on provider-specific proxy routes", async ({
    makeAgent,
    makeLlmProviderApiKey,
    makeOrganization,
    makeSecret,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);

    const organization = await makeOrganization();
    const secret = await makeSecret({ secret: { apiKey: "sk-openai" } });
    const providerKey = await makeLlmProviderApiKey(
      organization.id,
      secret.id,
      {
        provider: "openai",
      },
    );
    const agent = await makeAgent({
      organizationId: organization.id,
      name: "OAuth OpenAI Proxy",
      agentType: "llm_proxy",
      isDefault: true,
    });
    const { oauthClient } = await LlmOauthClientModel.create({
      organizationId: organization.id,
      authorId: crypto.randomUUID(),
      name: "Backend Service",
      providerApiKeys: [
        { provider: "openai", providerApiKeyId: providerKey.id },
      ],
    });
    const accessToken = "llm-provider-route-oauth-token";
    await OAuthAccessTokenModel.createClientCredentialsToken({
      tokenHash: createHash("sha256").update(accessToken).digest("base64url"),
      clientId: oauthClient.clientId,
      expiresAt: new Date(Date.now() + 60_000),
      scopes: [LLM_PROXY_OAUTH_SCOPE],
      referenceId: `llm-proxy:${oauthClient.id}`,
    });
    let capturedApiKey: string | undefined;
    vi.mocked(openaiAdapterFactory.createClient).mockImplementation(
      (apiKey) => {
        capturedApiKey = apiKey;
        return createOpenAiTestClient() as never;
      },
    );

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4o",
        messages: [{ role: "user", content: "Hello!" }],
        stream: false,
      },
    });

    expect(response.statusCode).toBe(200);

    const interactions = await InteractionModel.getAllInteractionsForProfile(
      agent.id,
    );
    const interaction = interactions[interactions.length - 1];
    expect(interaction.authMethod).toBe("oauth_client_credentials");
    expect(interaction.authenticatedAppId).toBe(oauthClient.id);
    expect(interaction.authenticatedAppName).toBe("Backend Service");
    expect(capturedApiKey).toBe("sk-openai");
  });

  test("accepts user OAuth access tokens on provider-specific proxy routes", async ({
    makeAgent,
    makeMember,
    makeOrganization,
    makeSecret,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);

    const organization = await makeOrganization();
    const user = await makeUser({ email: "oauth-route-user@example.com" });
    await makeMember(user.id, organization.id);
    const secret = await makeSecret({ secret: { apiKey: "sk-user-openai" } });
    await LlmProviderApiKeyModel.create({
      organizationId: organization.id,
      secretId: secret.id,
      name: "User OpenAI Key",
      provider: "openai",
      scope: "personal",
      userId: user.id,
      teamId: null,
      isPrimary: true,
    });
    const agent = await makeAgent({
      organizationId: organization.id,
      name: "User OAuth OpenAI Proxy",
      agentType: "llm_proxy",
      isDefault: true,
    });
    const clientId = `https://example.com/${crypto.randomUUID()}/client.json`;
    const oauthClientId = crypto.randomUUID();
    await OAuthClientModel.upsertFromCimd({
      id: oauthClientId,
      clientId,
      name: "Route OAuth App",
      redirectUris: ["http://localhost:3107/callback"],
      grantTypes: ["authorization_code"],
      responseTypes: ["code"],
      scopes: ["mcp"],
      tokenEndpointAuthMethod: "none",
      isPublic: true,
      metadata: { test: true },
    });
    const oauthClient = await OAuthClientModel.findByClientId(clientId);
    if (!oauthClient) {
      throw new Error("Expected OAuth client");
    }
    const accessToken = `user-provider-route-token-${crypto.randomUUID()}`;
    await OAuthAccessTokenModel.create({
      tokenHash: createHash("sha256").update(accessToken).digest("base64url"),
      clientId,
      userId: user.id,
      expiresAt: new Date(Date.now() + 60_000),
      scopes: [LLM_PROXY_OAUTH_SCOPE],
    });
    let capturedApiKey: string | undefined;
    vi.mocked(openaiAdapterFactory.createClient).mockImplementation(
      (apiKey) => {
        capturedApiKey = apiKey;
        return createOpenAiTestClient() as never;
      },
    );

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4o",
        messages: [{ role: "user", content: "Hello!" }],
        stream: false,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(capturedApiKey).toBe("sk-user-openai");

    const interactions = await InteractionModel.getAllInteractionsForProfile(
      agent.id,
    );
    const interaction = interactions[interactions.length - 1];
    expect(interaction.authMethod).toBe("oauth_user");
    expect(interaction.authenticatedAppId).toBe(oauthClientId);
    expect(oauthClient.id).toBe(oauthClientId);
    expect(interaction.authenticatedAppName).toBe("Route OAuth App");
    expect(interaction.userId).toBe(user.id);
  });

  test("rejects LLM OAuth client credentials without a matching provider mapping", async ({
    makeAgent,
    makeLlmProviderApiKey,
    makeOrganization,
    makeSecret,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);

    const organization = await makeOrganization();
    const secret = await makeSecret({ secret: { apiKey: "sk-anthropic" } });
    const providerKey = await makeLlmProviderApiKey(
      organization.id,
      secret.id,
      { provider: "anthropic" },
    );
    const agent = await makeAgent({
      organizationId: organization.id,
      name: "Unmapped OAuth OpenAI Proxy",
      agentType: "llm_proxy",
      isDefault: true,
    });
    const { oauthClient } = await LlmOauthClientModel.create({
      organizationId: organization.id,
      authorId: crypto.randomUUID(),
      name: "Unmapped Backend Service",
      providerApiKeys: [
        { provider: "anthropic", providerApiKeyId: providerKey.id },
      ],
    });
    const accessToken = "llm-provider-route-unmapped-token";
    await OAuthAccessTokenModel.createClientCredentialsToken({
      tokenHash: createHash("sha256").update(accessToken).digest("base64url"),
      clientId: oauthClient.clientId,
      expiresAt: new Date(Date.now() + 60_000),
      scopes: [LLM_PROXY_OAUTH_SCOPE],
      referenceId: `llm-proxy:${oauthClient.id}`,
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4o",
        messages: [{ role: "user", content: "Hello!" }],
        stream: false,
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toBe(
      'LLM OAuth client is not mapped to provider "openai".',
    );
  });

  test("rejects expired LLM OAuth access tokens on provider-specific proxy routes", async ({
    makeAgent,
    makeLlmProviderApiKey,
    makeOrganization,
    makeSecret,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);

    const organization = await makeOrganization();
    const secret = await makeSecret({ secret: { apiKey: "sk-openai" } });
    const providerKey = await makeLlmProviderApiKey(
      organization.id,
      secret.id,
      { provider: "openai" },
    );
    const agent = await makeAgent({
      organizationId: organization.id,
      name: "Expired OAuth OpenAI Proxy",
      agentType: "llm_proxy",
      isDefault: true,
    });
    const { oauthClient } = await LlmOauthClientModel.create({
      organizationId: organization.id,
      authorId: crypto.randomUUID(),
      name: "Expired Backend Service",
      providerApiKeys: [
        { provider: "openai", providerApiKeyId: providerKey.id },
      ],
    });
    const accessToken = "llm-provider-route-expired-token";
    await OAuthAccessTokenModel.createClientCredentialsToken({
      tokenHash: createHash("sha256").update(accessToken).digest("base64url"),
      clientId: oauthClient.clientId,
      expiresAt: new Date(Date.now() - 60_000),
      scopes: [LLM_PROXY_OAUTH_SCOPE],
      referenceId: `llm-proxy:${oauthClient.id}`,
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4o",
        messages: [{ role: "user", content: "Hello!" }],
        stream: false,
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().error.message).toBe(
      "Invalid LLM OAuth access token.",
    );
  });

  test("rejects LLM OAuth access tokens for disabled clients on provider-specific proxy routes", async ({
    makeAgent,
    makeLlmProviderApiKey,
    makeOrganization,
    makeSecret,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);

    const organization = await makeOrganization();
    const secret = await makeSecret({ secret: { apiKey: "sk-openai" } });
    const providerKey = await makeLlmProviderApiKey(
      organization.id,
      secret.id,
      { provider: "openai" },
    );
    const agent = await makeAgent({
      organizationId: organization.id,
      name: "Disabled OAuth OpenAI Proxy",
      agentType: "llm_proxy",
      isDefault: true,
    });
    const { oauthClient } = await LlmOauthClientModel.create({
      organizationId: organization.id,
      authorId: crypto.randomUUID(),
      name: "Disabled Backend Service",
      providerApiKeys: [
        { provider: "openai", providerApiKeyId: providerKey.id },
      ],
    });
    await db
      .update(schema.oauthClientsTable)
      .set({ disabled: true })
      .where(eq(schema.oauthClientsTable.id, oauthClient.id));
    const accessToken = "llm-provider-route-disabled-client-token";
    await OAuthAccessTokenModel.createClientCredentialsToken({
      tokenHash: createHash("sha256").update(accessToken).digest("base64url"),
      clientId: oauthClient.clientId,
      expiresAt: new Date(Date.now() + 60_000),
      scopes: [LLM_PROXY_OAUTH_SCOPE],
      referenceId: `llm-proxy:${oauthClient.id}`,
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4o",
        messages: [{ role: "user", content: "Hello!" }],
        stream: false,
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().error.message).toBe("LLM OAuth client is disabled.");
  });

  test("rejects access tokens linked to revoked refresh tokens on provider-specific proxy routes", async ({
    makeAgent,
    makeLlmProviderApiKey,
    makeOrganization,
    makeSecret,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);

    const organization = await makeOrganization();
    const user = await makeUser({ email: "revoked-oauth@example.com" });
    const secret = await makeSecret({ secret: { apiKey: "sk-openai" } });
    const providerKey = await makeLlmProviderApiKey(
      organization.id,
      secret.id,
      { provider: "openai" },
    );
    const agent = await makeAgent({
      organizationId: organization.id,
      name: "Revoked OAuth OpenAI Proxy",
      agentType: "llm_proxy",
      isDefault: true,
    });
    const { oauthClient } = await LlmOauthClientModel.create({
      organizationId: organization.id,
      authorId: user.id,
      name: "Revoked Backend Service",
      providerApiKeys: [
        { provider: "openai", providerApiKeyId: providerKey.id },
      ],
    });
    const refreshId = crypto.randomUUID();
    await db.insert(schema.oauthRefreshTokensTable).values({
      id: refreshId,
      token: "revoked-refresh-token",
      clientId: oauthClient.clientId,
      userId: user.id,
      expiresAt: new Date(Date.now() + 60_000),
      revoked: new Date(),
      scopes: [LLM_PROXY_OAUTH_SCOPE],
    });
    const accessToken = "llm-provider-route-revoked-refresh-token";
    const createdAccessToken =
      await OAuthAccessTokenModel.createClientCredentialsToken({
        tokenHash: createHash("sha256").update(accessToken).digest("base64url"),
        clientId: oauthClient.clientId,
        expiresAt: new Date(Date.now() + 60_000),
        scopes: [LLM_PROXY_OAUTH_SCOPE],
        referenceId: `llm-proxy:${oauthClient.id}`,
      });
    await db
      .update(schema.oauthAccessTokensTable)
      .set({ refreshId })
      .where(eq(schema.oauthAccessTokensTable.id, createdAccessToken.id));

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4o",
        messages: [{ role: "user", content: "Hello!" }],
        stream: false,
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().error.message).toBe(
      "Invalid LLM OAuth access token.",
    );
  });

  test("rejects LLM OAuth access tokens missing the proxy scope", async ({
    makeAgent,
    makeLlmProviderApiKey,
    makeOrganization,
    makeSecret,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);

    const organization = await makeOrganization();
    const secret = await makeSecret({ secret: { apiKey: "sk-openai" } });
    const providerKey = await makeLlmProviderApiKey(
      organization.id,
      secret.id,
      { provider: "openai" },
    );
    const agent = await makeAgent({
      organizationId: organization.id,
      name: "Wrong Scope OAuth OpenAI Proxy",
      agentType: "llm_proxy",
      isDefault: true,
    });
    const { oauthClient } = await LlmOauthClientModel.create({
      organizationId: organization.id,
      authorId: crypto.randomUUID(),
      name: "Wrong Scope Backend Service",
      providerApiKeys: [
        { provider: "openai", providerApiKeyId: providerKey.id },
      ],
    });
    const accessToken = "llm-provider-route-wrong-scope-token";
    await OAuthAccessTokenModel.createClientCredentialsToken({
      tokenHash: createHash("sha256").update(accessToken).digest("base64url"),
      clientId: oauthClient.clientId,
      expiresAt: new Date(Date.now() + 60_000),
      scopes: ["mcp"],
      referenceId: `llm-proxy:${oauthClient.id}`,
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4o",
        messages: [{ role: "user", content: "Hello!" }],
        stream: false,
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toBe(
      "Access token is missing LLM proxy scope.",
    );
  });
});

describe("OpenAI Responses proxy", () => {
  beforeEach(() => {
    vi.spyOn(openAiResponsesAdapterFactory, "createClient").mockImplementation(
      () => createOpenAiResponsesTestClient() as never,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("creates a response and records an openai responses interaction", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);

    await ModelModel.upsert({
      externalId: "openai/gpt-4o",
      provider: "openai",
      modelId: "gpt-4o",
      inputModalities: null,
      outputModalities: null,
      customPricePerMillionInput: "2.50",
      customPricePerMillionOutput: "10.00",
      lastSyncedAt: new Date(),
    });

    const agent = await makeAgent({ name: "Test Responses Agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const { InteractionModel } = await import("@/models");
    const initialInteractions =
      await InteractionModel.getAllInteractionsForProfile(agent.id);

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/responses`,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-key",
        "x-archestra-virtual-key": await makePassthroughCredential({
          organizationId: agent.organizationId,
          ownerId: owner.id,
        }),
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4o",
        input: "Hello!",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      object: "response",
      model: "gpt-4o",
      output: [
        expect.objectContaining({
          type: "message",
        }),
      ],
    });

    const interactions = await InteractionModel.getAllInteractionsForProfile(
      agent.id,
    );
    expect(interactions.length).toBe(initialInteractions.length + 1);
    const interaction = interactions[interactions.length - 1];
    expect(interaction.type).toBe("openai:responses");
    expect(interaction.model).toBe("gpt-4o");
    expect(interaction.inputTokens).toBe(12);
    expect(interaction.outputTokens).toBe(10);
  });

  test("streams responses as OpenAI Responses SSE events", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);

    const agent = await makeAgent({ name: "Test Streaming Responses Agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/responses`,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-key",
        "x-archestra-virtual-key": await makePassthroughCredential({
          organizationId: agent.organizationId,
          ownerId: owner.id,
        }),
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4o",
        input: "Hello!",
        stream: true,
      },
    });

    expect(response.statusCode).toBe(200);
    // Framed as OpenAI frames it: every event named on an `event:` line that
    // repeats its type, and no `[DONE]` sentinel after `response.completed`.
    const types = response.body
      .split("\n\n")
      .filter(Boolean)
      .map((frame) => {
        const [name, data, ...rest] = frame.split("\n");
        expect(rest).toEqual([]);
        const event = JSON.parse(data.slice("data: ".length));
        expect(name).toBe(`event: ${event.type}`);
        return event.type;
      });
    expect(types).toContain("response.output_text.delta");
    expect(types.at(-1)).toBe("response.completed");
    expect(response.body).not.toContain("[DONE]");
  });

  test("selects the OpenCode OAuth bridge only with a passthrough key and account ID", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);
    const agent = await makeAgent({ name: "OpenCode OAuth bridge" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const { value: passthroughToken, virtualKey } =
      await VirtualApiKeyModel.create({
        organizationId: agent.organizationId,
        name: "opencode-oauth-bridge",
        keyType: "passthrough",
        scope: "personal",
        authorId: owner.id,
      });
    let capturedOptions:
      | Parameters<typeof openAiResponsesAdapterFactory.createClient>[1]
      | undefined;
    vi.mocked(openAiResponsesAdapterFactory.createClient).mockImplementation(
      (_apiKey, options) => {
        capturedOptions = options;
        return createOpenAiResponsesTestClient() as never;
      },
    );

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/responses`,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer access-token",
        "x-archestra-virtual-key": passthroughToken,
        "x-archestra-opencode-oauth-bridge": "true",
        "chatgpt-account-id": "account_123",
        "x-openai-internal-codex-residency": "us",
        originator: "opencode",
        "session-id": "session_123",
        "user-agent": "opencode/test",
      },
      payload: { model: "gpt-5.6-sol", input: "Hello!" },
    });

    expect(response.statusCode).toBe(200);
    expect(capturedOptions?.openAiCodexPassthrough).toEqual({
      accessToken: "access-token",
      accountId: "account_123",
      residency: "us",
      originator: "opencode",
      sessionId: "session_123",
      userAgent: "opencode/test",
    });
    const interactions = await InteractionModel.getAllInteractionsForProfile(
      agent.id,
    );
    expect(interactions.at(-1)).toMatchObject({
      userId: owner.id,
      passthroughVirtualKeyId: virtualKey.id,
      authMethod: "passthrough_virtual_key",
      billingMode: "subscription",
    });
  });

  test("an ordinary member's own credential reaches a model the catalog has not seen", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);
    const agent = await makeAgent({ name: "Unlisted model caller" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const { value: passthroughToken } = await VirtualApiKeyModel.create({
      organizationId: agent.organizationId,
      name: "unlisted-model-key",
      keyType: "passthrough",
      scope: "personal",
      authorId: owner.id,
    });
    const model = "gpt-5.7-unlisted";

    const call = () =>
      app.inject({
        method: "POST",
        url: `/v1/openai/${agent.id}/responses`,
        headers: {
          "content-type": "application/json",
          authorization: "Bearer access-token",
          "x-archestra-virtual-key": passthroughToken,
        },
        payload: { model, input: "Hello!" },
      });

    // Twice on purpose: the first sighting catalogues the model, and the
    // second is the request that reads the policy written for it. A member
    // with no model grant of their own could reach an unlisted model before
    // scoped permissions existed, and must still reach it after.
    expect((await call()).statusCode).toBe(200);
    expect((await call()).statusCode).toBe(200);
    expect(
      await ModelModel.findByProviderAndModelId("openai", model),
    ).not.toBeNull();
  });

  test("routes a Codex ChatGPT bearer to its subscription backend without treating it as an IdP JWT", async ({
    makeAgent,
    makeIdentityProvider,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);
    const org = await makeOrganization();
    const idp = await makeIdentityProvider(org.id);
    const agent = await makeAgent({
      organizationId: org.id,
      identityProviderId: idp.id,
    });
    const owner = await makeUser();
    await makeMember(owner.id, org.id);
    const { value: passthroughToken, virtualKey } =
      await VirtualApiKeyModel.create({
        organizationId: org.id,
        name: "codex-subscription",
        keyType: "passthrough",
        scope: "personal",
        authorId: owner.id,
      });
    let capturedOptions:
      | Parameters<typeof openAiResponsesAdapterFactory.createClient>[1]
      | undefined;
    vi.mocked(openAiResponsesAdapterFactory.createClient).mockImplementation(
      (_apiKey, options) => {
        capturedOptions = options;
        return createOpenAiResponsesTestClient() as never;
      },
    );
    const accessToken = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signature";
    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/responses`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${accessToken}`,
        "x-archestra-virtual-key": passthroughToken,
        "chatgpt-account-id": "account_123",
        originator: "codex_cli_rs",
        version: "0.156.1",
        "user-agent": "codex_cli_rs/0.156.1",
      },
      payload: { model: "gpt-5.6-sol", input: "Hello!" },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(capturedOptions?.openAiCodexPassthrough).toMatchObject({
      accessToken,
      accountId: "account_123",
      originator: "codex_cli_rs",
      version: "0.156.1",
    });
    const interactions = await InteractionModel.getAllInteractionsForProfile(
      agent.id,
    );
    expect(interactions.at(-1)).toMatchObject({
      userId: owner.id,
      passthroughVirtualKeyId: virtualKey.id,
      authMethod: "passthrough_virtual_key",
      billingMode: "subscription",
    });
    expect(JSON.stringify(interactions)).not.toContain(accessToken);
  });

  test.for([
    "codex_exec",
    "Codex Desktop",
    "codex_work_desktop",
    // A host that embeds `codex app-server` sends its own client name.
    "openbot",
  ])(
    "routes a %s ChatGPT bearer to the subscription backend",
    async (originator, { makeAgent, makeMember, makeUser }) => {
      const app = createOpenAiRouteTestApp();
      await app.register(openAiProxyRoutes);
      const agent = await makeAgent({ name: "Codex exec subscription" });
      const owner = await makeUser();
      await makeMember(owner.id, agent.organizationId);
      const { value: passthroughToken } = await VirtualApiKeyModel.create({
        organizationId: agent.organizationId,
        name: "codex-exec-subscription",
        keyType: "passthrough",
        scope: "personal",
        authorId: owner.id,
      });
      let capturedOptions:
        | Parameters<typeof openAiResponsesAdapterFactory.createClient>[1]
        | undefined;
      vi.mocked(openAiResponsesAdapterFactory.createClient).mockImplementation(
        (_apiKey, options) => {
          capturedOptions = options;
          return createOpenAiResponsesTestClient() as never;
        },
      );
      const accessToken = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signature";
      const response = await app.inject({
        method: "POST",
        url: `/v1/openai/${agent.id}/responses`,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${accessToken}`,
          "x-archestra-virtual-key": passthroughToken,
          "chatgpt-account-id": "account_123",
          originator,
          "user-agent": `${originator}/0.162.0`,
        },
        payload: { model: "gpt-5.6-sol", input: "Hello!" },
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(capturedOptions?.openAiCodexPassthrough).toMatchObject({
        accessToken,
        accountId: "account_123",
        originator,
      });
      const interactions = await InteractionModel.getAllInteractionsForProfile(
        agent.id,
      );
      expect(interactions.at(-1)).toMatchObject({
        authMethod: "passthrough_virtual_key",
        billingMode: "subscription",
      });
      expect(JSON.stringify(interactions)).not.toContain(accessToken);
    },
  );

  test.for([
    ["a Work thread", "codex_work_desktop"],
    ["the Codex tab", "Codex Desktop"],
  ])(
    "records %s of the ChatGPT desktop app as a ChatGPT session",
    async ([, originator], { makeAgent, makeMember, makeUser }) => {
      const app = createOpenAiRouteTestApp();
      await app.register(openAiProxyRoutes);
      const agent = await makeAgent({ name: "ChatGPT desktop subscription" });
      const owner = await makeUser();
      await makeMember(owner.id, agent.organizationId);
      const { value: passthroughToken } = await VirtualApiKeyModel.create({
        organizationId: agent.organizationId,
        name: "chatgpt-desktop-subscription",
        keyType: "passthrough",
        scope: "personal",
        authorId: owner.id,
      });
      vi.mocked(openAiResponsesAdapterFactory.createClient).mockImplementation(
        () => createOpenAiResponsesTestClient() as never,
      );
      const thread = "01a19738-8f2a-7293-9a2b-77dfb6fff11a";
      const response = await app.inject({
        method: "POST",
        url: `/v1/openai/${agent.id}/responses`,
        headers: {
          "content-type": "application/json",
          authorization:
            "Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signature",
          "x-archestra-virtual-key": passthroughToken,
          // The desktop app reads Codex's config.toml and sends its agent id.
          "x-archestra-agent-id": "openai_codex",
          "chatgpt-account-id": "account_123",
          originator,
          "user-agent": "Codex Desktop/0.163.0 (Windows 10.0.26200; x86_64)",
          "session-id": thread,
        },
        payload: {
          model: "gpt-5.6-sol",
          input: "Hello!",
          client_metadata: { session_id: thread, thread_id: thread },
        },
      });

      expect(response.statusCode, response.body).toBe(200);
      const interactions = await InteractionModel.getAllInteractionsForProfile(
        agent.id,
      );
      expect(interactions.at(-1)).toMatchObject({
        externalAgentId: "chatgpt",
        sessionId: thread,
        sessionSource: "chatgpt_session",
        billingMode: "subscription",
      });
    },
  );

  test("routes the native verifier ChatGPT bearer to the subscription client and keeps API keys metered", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);
    const agent = await makeAgent({ name: "Codex verifier subscription" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const { value: passthroughToken } = await VirtualApiKeyModel.create({
      organizationId: agent.organizationId,
      name: "codex-verifier-subscription",
      keyType: "passthrough",
      scope: "personal",
      authorId: owner.id,
    });
    let capturedApiKey: string | undefined;
    let capturedOptions:
      | Parameters<typeof openAiResponsesAdapterFactory.createClient>[1]
      | undefined;
    vi.mocked(openAiResponsesAdapterFactory.createClient).mockImplementation(
      (apiKey, options) => {
        capturedApiKey = apiKey;
        capturedOptions = options;
        return createOpenAiResponsesTestClient() as never;
      },
    );
    const accessToken = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signature";
    const verifierHeaders = {
      "content-type": "application/json",
      originator: "archestra_codex_connection",
    };

    const denied = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/responses`,
      headers: {
        ...verifierHeaders,
        authorization: `Bearer ${accessToken}`,
        "chatgpt-account-id": "account_123",
      },
      payload: { model: "gpt-5.6-sol", input: "Hello!" },
    });
    expect(denied.statusCode).toBe(401);
    expect(denied.json().error.message).toMatch(/passthrough virtual key/i);

    const missingAccount = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/responses`,
      headers: {
        ...verifierHeaders,
        authorization: `Bearer ${accessToken}`,
        "x-archestra-virtual-key": passthroughToken,
      },
      payload: { model: "gpt-5.6-sol", input: "Hello!" },
    });
    expect(missingAccount.statusCode).toBe(400);
    expect(missingAccount.json().error.message).toMatch(/account ID/i);
    expect(openAiResponsesAdapterFactory.createClient).not.toHaveBeenCalled();

    const subscription = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/responses`,
      headers: {
        ...verifierHeaders,
        authorization: `Bearer ${accessToken}`,
        "x-archestra-virtual-key": passthroughToken,
        "chatgpt-account-id": "account_123",
      },
      payload: { model: "gpt-5.6-sol", input: "Hello!", tool_choice: "auto" },
    });
    expect(subscription.statusCode, subscription.body).toBe(200);
    expect(capturedOptions?.openAiCodexPassthrough).toMatchObject({
      accessToken,
      accountId: "account_123",
      originator: "archestra_codex_connection",
    });
    expect(capturedOptions?.openAiCodexPassthrough?.originator).not.toBe(
      "codex_cli_rs",
    );
    const subscriptionInteractions =
      await InteractionModel.getAllInteractionsForProfile(agent.id);
    expect(subscriptionInteractions.at(-1)).toMatchObject({
      authMethod: "passthrough_virtual_key",
      billingMode: "subscription",
      request: { tool_choice: "auto" },
      processedRequest: { tool_choice: "none" },
    });
    expect(JSON.stringify(subscriptionInteractions)).not.toContain(accessToken);

    capturedApiKey = undefined;
    const metered = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/responses`,
      headers: {
        ...verifierHeaders,
        authorization: "Bearer sk-own-test-key",
        "x-archestra-virtual-key": passthroughToken,
        "chatgpt-account-id": "account_123",
      },
      payload: { model: "gpt-4o", input: "Hello!" },
    });
    expect(metered.statusCode, metered.body).toBe(200);
    expect(capturedApiKey).toBe("sk-own-test-key");
    expect(
      vi.mocked(openAiResponsesAdapterFactory.createClient).mock.lastCall?.[1]
        ?.openAiCodexPassthrough,
    ).toBeUndefined();
    const meteredInteractions =
      await InteractionModel.getAllInteractionsForProfile(agent.id);
    expect(meteredInteractions.at(-1)).toMatchObject({
      authMethod: "passthrough_virtual_key",
      billingMode: "metered",
    });

    // A JWT without a ChatGPT account ID is not a ChatGPT login.
    capturedApiKey = undefined;
    const unrelated = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/responses`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${accessToken}`,
        "x-archestra-virtual-key": passthroughToken,
        originator: "codex_app_server",
      },
      payload: { model: "gpt-4o", input: "Hello!" },
    });
    expect(unrelated.statusCode, unrelated.body).toBe(200);
    expect(capturedApiKey).toBe(accessToken);
    expect(
      vi.mocked(openAiResponsesAdapterFactory.createClient).mock.lastCall?.[1]
        ?.openAiCodexPassthrough,
    ).toBeUndefined();
    const unrelatedInteractions =
      await InteractionModel.getAllInteractionsForProfile(agent.id);
    expect(unrelatedInteractions.at(-1)).toMatchObject({
      billingMode: "metered",
    });
  });

  test.for(
    [false, true].flatMap((stream) =>
      [
        "function_call",
        "custom_tool_call",
        "local_shell_call",
        ...(stream ? ["generated_frame", "malformed_frame"] : []),
      ].map((kind) => ({
        stream,
        kind,
      })),
    ),
  )(
    "blocks model actions before verifier delivery (stream=$stream, kind=$kind)",
    async ({ stream, kind }, { makeAgent, makeMember, makeUser }) => {
      const llmProxy = await makeAgent({ name: "Inference-only verifier" });
      const owner = await makeUser();
      await makeMember(owner.id, llmProxy.organizationId);
      const key = await VirtualApiKeyModel.create({
        organizationId: llmProxy.organizationId,
        name: "Verifier passthrough",
        scope: "personal",
        authorId: owner.id,
        keyType: "passthrough",
      });
      const calls: Record<string, unknown>[] = [];
      const item = {
        type: kind.endsWith("_frame") ? "message" : kind,
        id: "verification-item",
        call_id: "verification-call",
        name: "exec_command",
        arguments: '{"cmd":"do-not-execute"}',
        input: "do-not-execute",
        status: "completed",
        action: { type: "exec", command: ["do-not-execute"] },
      };
      const completed = {
        id: "verification-response",
        object: "response",
        created_at: 1,
        status: "completed",
        model: "gpt-4o",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      };
      if (kind.endsWith("_frame")) {
        const adapter = openAiResponsesAdapterFactory.createStreamAdapter();
        // A safe provider event must not allow a synthesized executable frame.
        vi.spyOn(adapter, "processChunk").mockReturnValue({
          sseData:
            kind === "malformed_frame"
              ? 'data: {"type":\n\n'
              : `event: response.output_item.added\ndata: ${JSON.stringify({
                  type: "response.output_item.added",
                  output_index: 0,
                  item: { ...item, type: "function_call" },
                })}\n\n`,
          isToolCallChunk: false,
          isFinal: false,
        });
        vi.spyOn(
          openAiResponsesAdapterFactory,
          "createStreamAdapter",
        ).mockReturnValue(adapter);
      }
      vi.spyOn(
        openAiResponsesAdapterFactory,
        "createClient",
      ).mockImplementation(
        () =>
          ({
            responses: {
              create: async (params: Record<string, unknown>) => {
                calls.push(params);
                return stream
                  ? {
                      async *[Symbol.asyncIterator]() {
                        yield {
                          type: "response.created",
                          response: {
                            ...completed,
                            status: "in_progress",
                            output: [],
                          },
                        };
                        yield {
                          type: "response.output_item.added",
                          sequence_number: 1,
                          output_index: 0,
                          item,
                        };
                        yield {
                          type: "response.output_item.done",
                          sequence_number: 2,
                          output_index: 0,
                          item,
                        };
                        yield {
                          type: "response.completed",
                          sequence_number: 3,
                          response: completed,
                        };
                      },
                    }
                  : completed;
              },
            },
          }) as never,
      );
      const app = createOpenAiRouteTestApp();
      await app.register(openAiProxyRoutes);
      const payload = {
        model: "gpt-4o",
        input: "Reply OK without using tools",
        stream,
        tool_choice: "auto",
        tools: [
          {
            type: "function",
            name: "exec_command",
            parameters: {
              type: "object",
              properties: { cmd: { type: "string" } },
            },
          },
        ],
      };
      const headers = {
        authorization: "Bearer sk-fixture",
        "x-archestra-virtual-key": key.value,
      };
      const result = await app.inject({
        method: "POST",
        url: `/v1/openai/${llmProxy.id}/responses`,
        headers: { ...headers, originator: "archestra_codex_connection" },
        payload,
      });
      const streamStarted = stream && !kind.endsWith("_frame");
      expect(result.statusCode, result.body).toBe(streamStarted ? 200 : 409);
      if (streamStarted) expect(result.body).toContain('"type":"error"');
      expect(result.body).toContain(
        kind === "malformed_frame"
          ? "Malformed response during Codex connection verification"
          : "does not permit model tool calls",
      );
      expect(result.body).not.toContain("do-not-execute");
      expect(result.body).not.toContain('"type":"function_call"');
      expect(calls[0].tool_choice).toBe("none");
      if (stream && kind === "function_call") {
        const normal = await app.inject({
          method: "POST",
          url: `/v1/openai/${llmProxy.id}/responses`,
          headers: { ...headers, originator: "codex_cli_rs" },
          payload,
        });
        expect(normal.statusCode, normal.body).toBe(200);
        expect(normal.body).toContain('"name":"exec_command"');
        expect(calls.at(-1)?.tool_choice).toBe("auto");
      }
      await app.close();
    },
  );

  test.for(["codex_cli_rs", "codex_work_desktop", "openbot"])(
    "does not forward a %s ChatGPT bearer without proxy access",
    async (originator, { makeAgent }) => {
      const app = createOpenAiRouteTestApp();
      await app.register(openAiProxyRoutes);
      const agent = await makeAgent({ name: "Codex subscription gate" });
      const response = await app.inject({
        method: "POST",
        url: `/v1/openai/${agent.id}/responses`,
        headers: {
          "content-type": "application/json",
          authorization:
            "Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signature",
          "chatgpt-account-id": "account_123",
          originator,
        },
        payload: { model: "gpt-5.6-sol", input: "Hello!" },
      });

      expect(response.statusCode).toBe(401);
      expect(response.json().error.message).toMatch(/passthrough virtual key/i);
      expect(openAiResponsesAdapterFactory.createClient).not.toHaveBeenCalled();
    },
  );

  test.for(["codex_cli_rs", "codex_work_desktop", "openbot"])(
    "lists %s subscription models only for a caller with proxy access",
    async (originator, { makeAgent, makeMember, makeUser }) => {
      const app = createOpenAiRouteTestApp();
      await app.register(openAiProxyRoutes);
      const agent = await makeAgent({ name: "Codex model listing" });
      const owner = await makeUser();
      await makeMember(owner.id, agent.organizationId);
      const { value: passthroughToken } = await VirtualApiKeyModel.create({
        organizationId: agent.organizationId,
        name: "codex-model-listing",
        keyType: "passthrough",
        scope: "personal",
        authorId: owner.id,
      });
      const headers = {
        authorization:
          "Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signature",
        "chatgpt-account-id": "account_123",
        originator,
      };
      const denied = await app.inject({
        method: "GET",
        url: `/v1/openai/${agent.id}/models`,
        headers,
      });
      expect(denied.statusCode).toBe(401);

      const fetchStub = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            models: [
              {
                slug: "gpt-5.6-sol",
                display_name: "GPT-5.6 Sol",
                context_window: 272000,
                default_reasoning_level: "high",
              },
            ],
          }),
          { status: 200 },
        ),
      );
      vi.stubGlobal("fetch", fetchStub);
      const allowed = await app.inject({
        method: "GET",
        url: `/v1/openai/${agent.id}/models`,
        headers: { ...headers, "x-archestra-virtual-key": passthroughToken },
      });
      expect(allowed.statusCode, allowed.body).toBe(200);
      expect(allowed.json().object).toBe("list");
      expect(allowed.json().data).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ object: "model", owned_by: "openai" }),
        ]),
      );
      expect(allowed.json().models).toEqual([
        {
          slug: "gpt-5.6-sol",
          display_name: "GPT-5.6 Sol",
          context_window: 272000,
          default_reasoning_level: "high",
        },
      ]);
      expect(fetchStub).toHaveBeenCalledOnce();
      expect(fetchStub.mock.calls[0]?.[0].toString()).toBe(
        "https://chatgpt.com/backend-api/codex/models",
      );
      const forwardedHeaders = new Headers(
        fetchStub.mock.calls[0]?.[1]?.headers,
      );
      expect(forwardedHeaders.get("authorization")).toBe(headers.authorization);
      expect(forwardedHeaders.get("chatgpt-account-id")).toBe("account_123");
      expect(forwardedHeaders.get("originator")).toBe(originator);
      expect(forwardedHeaders.has("x-archestra-virtual-key")).toBe(false);
    },
  );

  test("reports an upstream models error without exposing the subscription token", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);
    const agent = await makeAgent({ name: "Codex models error" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const { value: passthroughToken } = await VirtualApiKeyModel.create({
      organizationId: agent.organizationId,
      name: "codex-models-error",
      keyType: "passthrough",
      scope: "personal",
      authorId: owner.id,
    });
    const accessToken = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signature";
    const fetchStub = vi
      .fn()
      .mockResolvedValueOnce(new Response("Forbidden", { status: 403 }))
      .mockResolvedValueOnce(new Response("<html>Unavailable</html>"))
      .mockRejectedValueOnce(new Error("network unavailable"));
    vi.stubGlobal("fetch", fetchStub);

    for (const status of [403, 502, 502]) {
      const response = await app.inject({
        method: "GET",
        url: `/v1/openai/${agent.id}/models`,
        headers: {
          authorization: `Bearer ${accessToken}`,
          "x-archestra-virtual-key": passthroughToken,
          "chatgpt-account-id": "account_123",
          originator: "codex_exec",
        },
      });
      expect(response.statusCode, response.body).toBe(status);
      expect(response.body).not.toContain(accessToken);
    }
    expect(fetchStub).toHaveBeenCalledTimes(3);
  });

  test("lists subscription models for codex exec without sending its bearer to OpenAI", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);
    const agent = await makeAgent({ name: "Codex exec models" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const { value: passthroughToken } = await VirtualApiKeyModel.create({
      organizationId: agent.organizationId,
      name: "codex-exec-model-listing",
      keyType: "passthrough",
      scope: "personal",
      authorId: owner.id,
    });
    const fetchStub = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          models: [
            {
              slug: "gpt-5.6-sol",
              display_name: "GPT-5.6 Sol",
              context_window: 272000,
            },
          ],
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchStub);
    const denied = await app.inject({
      method: "GET",
      url: `/v1/openai/${agent.id}/models`,
      headers: {
        authorization:
          "Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signature",
        "chatgpt-account-id": "account_123",
        originator: "codex_exec",
      },
    });
    expect(denied.statusCode).toBe(401);
    expect(fetchStub).not.toHaveBeenCalled();

    const response = await app.inject({
      method: "GET",
      url: `/v1/openai/${agent.id}/models?client_version=0.156.1`,
      headers: {
        authorization:
          "Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signature",
        "x-archestra-virtual-key": passthroughToken,
        "chatgpt-account-id": "account_123",
        originator: "codex_exec",
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().models).toEqual([
      {
        slug: "gpt-5.6-sol",
        display_name: "GPT-5.6 Sol",
        context_window: 272000,
      },
    ]);
    expect(fetchStub).toHaveBeenCalledOnce();
    expect(fetchStub.mock.calls[0]?.[0].toString()).toBe(
      "https://chatgpt.com/backend-api/codex/models?client_version=0.156.1",
    );
  });

  test("keeps a Codex provider API key on the metered OpenAI endpoint", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);
    const agent = await makeAgent({ name: "Codex provider API key" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const { value: passthroughToken } = await VirtualApiKeyModel.create({
      organizationId: agent.organizationId,
      name: "codex-api-key-attribution",
      keyType: "passthrough",
      scope: "personal",
      authorId: owner.id,
    });
    let capturedApiKey: string | undefined;
    let capturedOptions:
      | Parameters<typeof openAiResponsesAdapterFactory.createClient>[1]
      | undefined;
    vi.mocked(openAiResponsesAdapterFactory.createClient).mockImplementation(
      (apiKey, options) => {
        capturedApiKey = apiKey;
        capturedOptions = options;
        return createOpenAiResponsesTestClient() as never;
      },
    );
    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/responses`,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sk-own-test-key",
        "x-archestra-virtual-key": passthroughToken,
        "chatgpt-account-id": "account_123",
        originator: "codex_cli_rs",
        "user-agent": "codex_cli_rs/0.156.1",
      },
      payload: { model: "gpt-4o", input: "Hello!" },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(capturedApiKey).toBe("sk-own-test-key");
    expect(capturedOptions?.openAiCodexPassthrough).toBeUndefined();
    const interactions = await InteractionModel.getAllInteractionsForProfile(
      agent.id,
    );
    expect(interactions.at(-1)).toMatchObject({
      userId: owner.id,
      authMethod: "passthrough_virtual_key",
      billingMode: "metered",
    });
  });

  test("maps a Codex virtual API key to its provider credential", async ({
    makeAgent,
    makeLlmProviderApiKey,
    makeSecret,
    makeUser,
    makeMember,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);
    const agent = await makeAgent({ name: "Codex mapped key" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const secret = await makeSecret({
      secret: { apiKey: "sk-mapped-provider-key" },
    });
    const providerKey = await makeLlmProviderApiKey(
      agent.organizationId,
      secret.id,
      { provider: "openai" },
    );
    const { value: virtualKey } = await VirtualApiKeyModel.create({
      organizationId: agent.organizationId,
      name: "codex-mapped-key",
      scope: "personal",
      authorId: owner.id,
      providerApiKeys: [
        { provider: "openai", providerApiKeyId: providerKey.id },
      ],
    });
    let capturedApiKey: string | undefined;
    let capturedOptions:
      | Parameters<typeof openAiResponsesAdapterFactory.createClient>[1]
      | undefined;
    vi.mocked(openAiResponsesAdapterFactory.createClient).mockImplementation(
      (apiKey, options) => {
        capturedApiKey = apiKey;
        capturedOptions = options;
        return createOpenAiResponsesTestClient() as never;
      },
    );
    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/responses`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${virtualKey}`,
        originator: "codex_cli_rs",
      },
      payload: { model: "gpt-4o", input: "Hello!" },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(capturedApiKey).toBe("sk-mapped-provider-key");
    expect(capturedOptions?.openAiCodexPassthrough).toBeUndefined();
    const interactions = await InteractionModel.getAllInteractionsForProfile(
      agent.id,
    );
    expect(interactions.at(-1)).toMatchObject({
      userId: owner.id,
      authMethod: "virtual_key",
      billingMode: "metered",
    });
  });

  test("rejects a signaled bridge request without a ChatGPT account ID before upstream creation", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);
    const agent = await makeAgent({ name: "Missing OpenCode account" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    const { value: passthroughToken } = await VirtualApiKeyModel.create({
      organizationId: agent.organizationId,
      name: "missing-opencode-account",
      keyType: "passthrough",
      scope: "personal",
      authorId: owner.id,
    });
    const createClientSpy = vi.mocked(
      openAiResponsesAdapterFactory.createClient,
    );

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/responses`,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer access-token",
        "x-archestra-virtual-key": passthroughToken,
        "x-archestra-opencode-oauth-bridge": "true",
      },
      payload: { model: "gpt-5.6-sol", input: "Hello!" },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toMatch(/account ID/i);
    expect(createClientSpy).not.toHaveBeenCalled();
  });

  test("does not select the bridge from its header alone", async ({
    makeAgent,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);
    const agent = await makeAgent({ name: "Unsigned OpenCode bridge" });
    let capturedOptions:
      | Parameters<typeof openAiResponsesAdapterFactory.createClient>[1]
      | undefined;
    vi.mocked(openAiResponsesAdapterFactory.createClient).mockImplementation(
      (_apiKey, options) => {
        capturedOptions = options;
        return createOpenAiResponsesTestClient() as never;
      },
    );

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/responses`,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer ordinary-api-key",
        "x-archestra-opencode-oauth-bridge": "true",
        "chatgpt-account-id": "account_123",
      },
      payload: { model: "gpt-4o", input: "Hello!" },
    });

    // A bare provider key is refused by the platform-credential gate, so the
    // bridge header alone never reaches bridge selection.
    expect(response.statusCode).toBe(401);
    expect(capturedOptions?.openAiCodexPassthrough).toBeUndefined();
  });
});

describe("OpenAI streaming mode", () => {
  let openAiStubOptions: { interruptAtChunk?: number };

  beforeEach(() => {
    openAiStubOptions = {};
    vi.spyOn(openaiAdapterFactory, "createClient").mockImplementation(
      () => createOpenAiTestClient(openAiStubOptions) as never,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("streaming mode completes normally and records interaction", async ({
    makeAgent,
    makeMember,
    makeUser,
  }) => {
    const app = createOpenAiRouteTestApp();
    await app.register(openAiProxyRoutes);

    await ModelModel.upsert({
      externalId: "openai/gpt-4o",
      provider: "openai",
      modelId: "gpt-4o",
      inputModalities: null,
      outputModalities: null,
      customPricePerMillionInput: "2.50",
      customPricePerMillionOutput: "10.00",
      lastSyncedAt: new Date(),
    });

    const agent = await makeAgent({ name: "Test Streaming Agent" });
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);

    const { InteractionModel } = await import("@/models");

    const initialInteractions =
      await InteractionModel.getAllInteractionsForProfile(agent.id);
    const initialCount = initialInteractions.length;

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${agent.id}/chat/completions`,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-key",
        "x-archestra-virtual-key": await makePassthroughCredential({
          organizationId: agent.organizationId,
          ownerId: owner.id,
        }),
        "user-agent": "test-client",
      },
      payload: {
        model: "gpt-4o",
        messages: [{ role: "user", content: "Hello!" }],
        stream: true,
      },
    });

    expect(response.statusCode).toBe(200);

    const body = response.body;
    expect(body).toContain("data: ");
    expect(body).toContain('"finish_reason":"stop"');

    await new Promise((resolve) => setTimeout(resolve, 100));

    const interactions = await InteractionModel.getAllInteractionsForProfile(
      agent.id,
    );
    expect(interactions.length).toBe(initialCount + 1);

    const interaction = interactions[interactions.length - 1];

    expect(interaction.type).toBe("openai:chatCompletions");
    expect(interaction.model).toBe("gpt-4o");
    expect(interaction.inputTokens).toBe(12);
    expect(interaction.outputTokens).toBe(10);
    expect(interaction.cost).toBeTruthy();
    expect(interaction.baselineCost).toBeTruthy();
    expect(typeof interaction.cost).toBe("string");
    expect(typeof interaction.baselineCost).toBe("string");
  });

  test(
    "streaming mode interrupted still records interaction",
    {
      timeout: 10000,
    },
    async ({ makeAgent, makeMember, makeUser }) => {
      const app = Fastify().withTypeProvider<ZodTypeProvider>();
      app.setValidatorCompiler(validatorCompiler);
      app.setSerializerCompiler(serializerCompiler);

      // Configure stub to interrupt at chunk 4 (after usage chunk but before stream completes)
      openAiStubOptions.interruptAtChunk = 4;

      await app.register(openAiProxyRoutes);

      await ModelModel.upsert({
        externalId: "openai/gpt-4o",
        provider: "openai",
        modelId: "gpt-4o",
        inputModalities: null,
        outputModalities: null,
        customPricePerMillionInput: "2.50",
        customPricePerMillionOutput: "10.00",
        lastSyncedAt: new Date(),
      });

      const agent = await makeAgent({
        name: "Test Interrupted Streaming Agent",
      });
      const owner = await makeUser();
      await makeMember(owner.id, agent.organizationId);

      const { InteractionModel } = await import("@/models");

      const initialInteractions =
        await InteractionModel.getAllInteractionsForProfile(agent.id);
      const initialCount = initialInteractions.length;

      const response = await app.inject({
        method: "POST",
        url: `/v1/openai/${agent.id}/chat/completions`,
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-key",
          "x-archestra-virtual-key": await makePassthroughCredential({
            organizationId: agent.organizationId,
            ownerId: owner.id,
          }),
          "user-agent": "test-client",
        },
        payload: {
          model: "gpt-4o",
          messages: [{ role: "user", content: "Hello!" }],
          stream: true,
        },
      });

      // Stream ends early but request should complete successfully
      expect(response.statusCode).toBe(200);

      await new Promise((resolve) => setTimeout(resolve, 200));

      // Verify interaction was still recorded despite interruption
      const interactions = await InteractionModel.getAllInteractionsForProfile(
        agent.id,
      );
      expect(interactions.length).toBe(initialCount + 1);

      const interaction = interactions[interactions.length - 1];

      expect(interaction.type).toBe("openai:chatCompletions");
      expect(interaction.model).toBe("gpt-4o");
      expect(interaction.inputTokens).toBe(12);
      expect(interaction.outputTokens).toBe(10);
      expect(interaction.cost).toBeTruthy();
      expect(interaction.baselineCost).toBeTruthy();
    },
  );

  test(
    "streaming mode interrupted before usage handles gracefully",
    {
      timeout: 10000,
    },
    async ({ makeAgent, makeMember, makeUser }) => {
      const app = Fastify().withTypeProvider<ZodTypeProvider>();
      app.setValidatorCompiler(validatorCompiler);
      app.setSerializerCompiler(serializerCompiler);

      // Configure stub to interrupt at chunk 2 (before usage chunk)
      openAiStubOptions.interruptAtChunk = 2;

      await app.register(openAiProxyRoutes);

      await ModelModel.upsert({
        externalId: "openai/gpt-4o",
        provider: "openai",
        modelId: "gpt-4o",
        inputModalities: null,
        outputModalities: null,
        customPricePerMillionInput: "2.50",
        customPricePerMillionOutput: "10.00",
        lastSyncedAt: new Date(),
      });

      const agent = await makeAgent({
        name: "Test Interrupted Before Usage Agent",
      });
      const owner = await makeUser();
      await makeMember(owner.id, agent.organizationId);

      const response = await app.inject({
        method: "POST",
        url: `/v1/openai/${agent.id}/chat/completions`,
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-key",
          "x-archestra-virtual-key": await makePassthroughCredential({
            organizationId: agent.organizationId,
            ownerId: owner.id,
          }),
          "user-agent": "test-client",
        },
        payload: {
          model: "gpt-4o",
          messages: [{ role: "user", content: "Hello!" }],
          stream: true,
        },
      });

      // Request should complete without error even when stream is interrupted
      expect(response.statusCode).toBe(200);

      // Response should have partial SSE data
      expect(response.body).toContain("data: ");
    },
  );
});

describe("OpenAI proxy on a ChatGPT subscription", () => {
  test.for([
    {
      endpoint: "chat/completions",
      payload: {
        model: "gpt-5.5",
        messages: [{ role: "user", content: "Hello!" }],
      },
    },
    { endpoint: "responses", payload: { model: "gpt-5.5", input: "Hello!" } },
  ])(
    "keeps each agent's requests in one session on one Codex prompt cache ($endpoint)",
    async (
      { endpoint, payload },
      { makeAgent, makeLlmProviderApiKey, makeMember, makeSecret, makeUser },
    ) => {
      const app = createOpenAiRouteTestApp();
      await app.register(openAiProxyRoutes);
      const agent = await makeAgent({ name: "ChatGPT subscription agent" });
      const delegatedAgent = await makeAgent({
        name: "ChatGPT subscription sub-agent",
        organizationId: agent.organizationId,
      });
      const owner = await makeUser();
      await makeMember(owner.id, agent.organizationId);
      const secret = await makeSecret({
        secret: {
          apiKey: encodeOpenAiCodexCredential({
            refreshToken: "rt_subscription",
            accountId: "account_123",
            accessToken: "at_subscription",
            accessTokenExpiresAtMs: Date.now() + 60 * 60 * 1000,
          }),
        },
      });
      const providerKey = await makeLlmProviderApiKey(
        agent.organizationId,
        secret.id,
        { provider: "openai", userId: owner.id },
      );
      const { value: virtualKey } = await VirtualApiKeyModel.create({
        organizationId: agent.organizationId,
        name: "chatgpt-subscription-cache",
        scope: "personal",
        authorId: owner.id,
        providerApiKeys: [
          { provider: "openai", providerApiKeyId: providerKey.id },
        ],
      });
      const upstream: Array<{
        sessionHeader: string | null;
        promptCacheKey: unknown;
      }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
          upstream.push({
            sessionHeader: new Headers(init?.headers).get("session-id"),
            promptCacheKey: JSON.parse(String(init?.body)).prompt_cache_key,
          });
          const completed = {
            id: "resp_subscription",
            object: "response",
            created_at: Math.floor(Date.now() / 1000),
            status: "completed",
            model: "gpt-5.5",
            output: [
              {
                id: "msg_subscription",
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "Hi", annotations: [] }],
              },
            ],
            usage: {
              input_tokens: 1000,
              input_tokens_details: { cached_tokens: 896 },
              output_tokens: 2,
              total_tokens: 1002,
            },
          };
          const events = [
            { type: "response.output_text.delta", delta: "Hi" },
            { type: "response.completed", response: completed },
          ];
          return new Response(
            events
              .map(
                (event) =>
                  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
              )
              .join(""),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }),
      );

      // The second agent stands for a delegated agent, which runs in its
      // parent's session.
      for (const [agentId, sessionId] of [
        [agent.id, "run-1"],
        [agent.id, "run-1"],
        [agent.id, "run-2"],
        [delegatedAgent.id, "run-1"],
      ]) {
        const response = await app.inject({
          method: "POST",
          url: `/v1/openai/${agentId}/${endpoint}`,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${virtualKey}`,
            [SESSION_ID_HEADER]: sessionId,
          },
          payload,
        });
        expect(response.statusCode, response.body).toBe(200);
      }

      const [first, second, otherRun, delegated] = upstream;
      expect(upstream).toHaveLength(4);
      expect(first.sessionHeader).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(first.promptCacheKey).toBe(first.sessionHeader);
      expect(second).toEqual(first);
      expect(otherRun.sessionHeader).not.toBe(first.sessionHeader);
      expect(otherRun.promptCacheKey).toBe(otherRun.sessionHeader);
      expect(delegated.sessionHeader).not.toBe(first.sessionHeader);
      expect(delegated.promptCacheKey).toBe(delegated.sessionHeader);
      const interactions = await InteractionModel.getAllInteractionsForProfile(
        agent.id,
      );
      expect(interactions.at(-1)).toMatchObject({ cacheReadTokens: 896 });
    },
  );
});

describe("OpenAI proxy routing", () => {
  let app: FastifyInstance;
  let mockUpstream: FastifyInstance;
  let upstreamPort: number;

  beforeEach(async () => {
    mockUpstream = Fastify();

    mockUpstream.get("/v1/models", async () => ({
      object: "list",
      data: [
        {
          id: "gpt-4",
          object: "model",
          created: 1687882411,
          owned_by: "openai",
        },
        {
          id: "gpt-3.5-turbo",
          object: "model",
          created: 1677610602,
          owned_by: "openai",
        },
      ],
    }));

    mockUpstream.get("/v1/models/:model", async (request) => ({
      id: (request.params as { model: string }).model,
      object: "model",
      created: 1687882411,
      owned_by: "openai",
    }));

    await mockUpstream.listen({ port: 0 });
    const address = mockUpstream.server.address();
    upstreamPort = typeof address === "string" ? 0 : address?.port || 0;

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);

    const originalBaseUrl = config.llm.openai.baseUrl;
    config.llm.openai.baseUrl = `http://localhost:${upstreamPort}`;

    await app.register(async (fastify) => {
      const fastifyHttpProxy = (await import("@fastify/http-proxy")).default;
      const API_PREFIX = "/v1/openai";
      const CHAT_COMPLETIONS_SUFFIX = "chat/completions";

      await fastify.register(fastifyHttpProxy, {
        upstream: `http://localhost:${upstreamPort}`,
        prefix: API_PREFIX,
        rewritePrefix: "/v1",
        preHandler: (request, reply, next) => {
          const urlPath = request.url.split("?")[0];
          if (
            request.method === "POST" &&
            urlPath.endsWith(CHAT_COMPLETIONS_SUFFIX)
          ) {
            reply.code(400).send({
              error: {
                message:
                  "Chat completions requests should use the dedicated endpoint",
                type: "invalid_request_error",
              },
            });
            return;
          }

          const pathAfterPrefix = request.url.replace(API_PREFIX, "");
          const uuidMatch = pathAfterPrefix.match(
            /^\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/.*)?$/i,
          );

          if (uuidMatch) {
            const remainingPath = uuidMatch[2] || "";
            request.raw.url = `${API_PREFIX}${remainingPath}`;
          }

          next();
        },
      });
    });

    config.llm.openai.baseUrl = originalBaseUrl;
  });

  afterEach(async () => {
    await app.close();
    await mockUpstream.close();
  });

  test("proxies /v1/openai/models without UUID", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/v1/openai/models",
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.object).toBe("list");
    expect(body.data).toHaveLength(2);
  });

  test("strips UUID and proxies /v1/openai/:uuid/models", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/v1/openai/44f56e01-7167-42c1-88ee-64b566fbc34d/models",
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.object).toBe("list");
    expect(body.data).toHaveLength(2);
  });

  test("strips UUID and proxies /v1/openai/:uuid/models/:model", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/v1/openai/44f56e01-7167-42c1-88ee-64b566fbc34d/models/gpt-4",
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.id).toBe("gpt-4");
    expect(body.object).toBe("model");
  });

  test("does not strip non-UUID segments", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/v1/openai/not-a-uuid/models",
    });

    // This should try to proxy to /v1/not-a-uuid/models which won't exist
    expect(response.statusCode).toBe(404);
  });

  test("skips proxy for chat/completions routes", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/openai/chat/completions",
      headers: {
        "content-type": "application/json",
      },
      payload: {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Hello!" }],
      },
    });

    // Should get 400 because the preHandler blocks proxy forwarding with a clean error response
    expect(response.statusCode).toBe(400);
  });

  test("skips proxy for chat/completions routes with UUID", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/openai/44f56e01-7167-42c1-88ee-64b566fbc34d/chat/completions",
      headers: {
        "content-type": "application/json",
      },
      payload: {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Hello!" }],
      },
    });

    // Should get 400 because the preHandler blocks proxy forwarding with a clean error response
    expect(response.statusCode).toBe(400);
  });
});
