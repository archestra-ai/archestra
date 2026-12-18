import { RouteId } from "@archestra/shared";
import fastifyHttpProxy from "@fastify/http-proxy";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  createVertexClientForLocation,
  resolveVertexLocation,
} from "@/clients/gemini-client";
import config from "@/config";
import logger from "@/logging";
import { LlmProviderApiKeyModel } from "@/models";
import ModelModel from "@/models/model";
import {
  constructResponseSchema,
  ErrorResponsesSchema,
  Gemini,
  OpenAi,
  UuidIdSchema,
} from "@/types";
import { geminiEmbeddingsAdapterFactory } from "../adapters";
import {
  type GeminiRequestWithModel,
  geminiAdapterFactory,
} from "../adapters/gemini";
import { PROXY_API_PREFIX, PROXY_BODY_LIMIT } from "../common";
import {
  createPassthroughAuthenticator,
  validateVirtualApiKey,
} from "../llm-proxy-auth";
import { handleLLMProxy } from "../llm-proxy-handler";
import { cleanForwardedBody } from "./proxy-prehandler";

/**
 * NOTE: Gemini uses colon-literals in their routes. For fastify, double colon is used to escape the colon-literal in
 * the route
 */
const geminiProxyRoutes: FastifyPluginAsyncZod = async (fastify) => {
  const API_PREFIX = `${PROXY_API_PREFIX}/gemini`;

  logger.debug("[UnifiedProxy] Registering unified Gemini routes");

  /**
   * Register HTTP proxy for all Gemini routes EXCEPT generateContent and streamGenerateContent.
   * The client's API version is kept: /v1/gemini/v1beta/cachedContents goes to
   * https://generativelanguage.googleapis.com/v1beta/cachedContents. Several
   * endpoints, cachedContents among them, exist only on v1beta.
   */
  await fastify.register(fastifyHttpProxy, {
    upstream: config.llm.gemini.baseUrl,
    prefix: `${API_PREFIX}/v1beta`,
    rewritePrefix: "/v1beta",
    preHandler: createGeminiProxyPreHandler(),
    replyOptions: { rewriteRequestHeaders: stripArchestraHeaders },
  });

  await fastify.register(fastifyHttpProxy, {
    upstream: config.llm.gemini.baseUrl,
    prefix: `${API_PREFIX}/:agentId/v1beta`,
    rewritePrefix: "/v1beta",
    preHandler: createGeminiProxyPreHandler(),
    replyOptions: { rewriteRequestHeaders: stripArchestraHeaders },
  });

  const EMBEDDINGS_SUFFIX = "/embeddings";

  /**
   * OpenAI-compatible embeddings endpoint (default agent).
   *
   * Accepts an OpenAI-shaped embeddings request and translates it to Gemini's
   * native `embedContent` API, returning an OpenAI-shaped response. This lets
   * OpenAI SDK clients call Gemini embeddings without using Gemini's native
   * `models/{model}:embedContent` route (still reachable via the proxy above).
   */
  fastify.post(
    `${API_PREFIX}${EMBEDDINGS_SUFFIX}`,
    {
      bodyLimit: PROXY_BODY_LIMIT,
      schema: {
        operationId: RouteId.GeminiEmbeddingsWithDefaultAgent,
        description: "Create embeddings with Gemini (uses default agent)",
        tags: ["LLM Proxy"],
        body: OpenAi.API.EmbeddingRequestSchema,
        headers: OpenAi.API.ChatCompletionsHeadersSchema,
        response: constructResponseSchema(OpenAi.API.EmbeddingResponseSchema),
      },
    },
    async (request, reply) => {
      logger.debug(
        { url: request.url },
        "[UnifiedProxy] Handling Gemini embeddings request (default agent)",
      );
      return handleLLMProxy(
        request.body as OpenAi.Types.EmbeddingRequest,
        request,
        reply,
        geminiEmbeddingsAdapterFactory,
      );
    },
  );

  /**
   * OpenAI-compatible embeddings endpoint (specific agent).
   */
  fastify.post(
    `${API_PREFIX}/:agentId${EMBEDDINGS_SUFFIX}`,
    {
      bodyLimit: PROXY_BODY_LIMIT,
      schema: {
        operationId: RouteId.GeminiEmbeddingsWithAgent,
        description: "Create embeddings with Gemini for a specific agent",
        tags: ["LLM Proxy"],
        params: z.object({
          agentId: UuidIdSchema,
        }),
        body: OpenAi.API.EmbeddingRequestSchema,
        headers: OpenAi.API.ChatCompletionsHeadersSchema,
        response: constructResponseSchema(OpenAi.API.EmbeddingResponseSchema),
      },
    },
    async (request, reply) => {
      logger.debug(
        { url: request.url, agentId: request.params.agentId },
        "[UnifiedProxy] Handling Gemini embeddings request (with agent)",
      );
      return handleLLMProxy(
        request.body as OpenAi.Types.EmbeddingRequest,
        request,
        reply,
        geminiEmbeddingsAdapterFactory,
      );
    },
  );

  /**
   * Generate route endpoint pattern for Gemini
   * Uses regex param syntax to handle the colon-literal properly
   */
  const generateRouteEndpoint = (
    verb: "generateContent" | "streamGenerateContent",
    includeAgentId = false,
  ) =>
    `${API_PREFIX}/${includeAgentId ? ":agentId/" : ""}v1beta/models/:model(^.+$)::${verb}`;

  /**
   * Default agent endpoint for Gemini generateContent (non-streaming)
   */
  fastify.post(
    generateRouteEndpoint("generateContent"),
    {
      bodyLimit: PROXY_BODY_LIMIT,
      schema: {
        description: "Generate content using Gemini (default agent)",
        summary: "Generate content using Gemini",
        tags: ["LLM Proxy"],
        params: z.object({
          model: z.string().describe("The model to use"),
        }),
        headers: Gemini.API.GenerateContentHeadersSchema,
        body: Gemini.API.GenerateContentRequestSchema,
        response: constructResponseSchema(
          Gemini.API.GenerateContentResponseSchema,
        ),
      },
    },
    async (request, reply) => {
      logger.debug(
        { url: request.url, model: request.params.model },
        "[UnifiedProxy] Handling Gemini request (default agent, non-streaming)",
      );
      // Inject model and streaming flag into body for adapter
      const requestWithModel: GeminiRequestWithModel = {
        ...request.body,
        _model: request.params.model,
        _isStreaming: false,
      };

      return handleLLMProxy(
        requestWithModel,
        request,
        reply,
        geminiAdapterFactory,
      );
    },
  );

  /**
   * Default agent endpoint for Gemini streamGenerateContent (streaming)
   */
  fastify.post(
    generateRouteEndpoint("streamGenerateContent"),
    {
      bodyLimit: PROXY_BODY_LIMIT,
      schema: {
        description: "Stream generated content using Gemini (default agent)",
        summary: "Stream generated content using Gemini",
        tags: ["LLM Proxy"],
        params: z.object({
          model: z.string().describe("The model to use"),
        }),
        headers: Gemini.API.GenerateContentHeadersSchema,
        body: Gemini.API.GenerateContentRequestSchema,
        // Streaming responses don't have a schema
        response: ErrorResponsesSchema,
      },
    },
    async (request, reply) => {
      logger.debug(
        { url: request.url, model: request.params.model },
        "[UnifiedProxy] Handling Gemini request (default agent, streaming)",
      );
      // Inject model and streaming flag into body for adapter
      const requestWithModel: GeminiRequestWithModel = {
        ...request.body,
        _model: request.params.model,
        _isStreaming: true,
      };

      return handleLLMProxy(
        requestWithModel,
        request,
        reply,
        geminiAdapterFactory,
      );
    },
  );

  /**
   * Agent-specific endpoint for Gemini generateContent (non-streaming)
   */
  fastify.post(
    generateRouteEndpoint("generateContent", true),
    {
      bodyLimit: PROXY_BODY_LIMIT,
      schema: {
        description: "Generate content using Gemini with specific agent",
        summary: "Generate content using Gemini (specific agent)",
        tags: ["LLM Proxy"],
        params: z.object({
          agentId: UuidIdSchema,
          model: z.string().describe("The model to use"),
        }),
        headers: Gemini.API.GenerateContentHeadersSchema,
        body: Gemini.API.GenerateContentRequestSchema,
        response: constructResponseSchema(
          Gemini.API.GenerateContentResponseSchema,
        ),
      },
    },
    async (request, reply) => {
      logger.debug(
        {
          url: request.url,
          agentId: request.params.agentId,
          model: request.params.model,
        },
        "[UnifiedProxy] Handling Gemini request (with agent, non-streaming)",
      );

      // Inject model and streaming flag into body for adapter
      const requestWithModel: GeminiRequestWithModel = {
        ...request.body,
        _model: request.params.model,
        _isStreaming: false,
      };

      return handleLLMProxy(
        requestWithModel,
        request,
        reply,
        geminiAdapterFactory,
      );
    },
  );

  /**
   * Agent-specific endpoint for Gemini streamGenerateContent (streaming)
   */
  fastify.post(
    generateRouteEndpoint("streamGenerateContent", true),
    {
      bodyLimit: PROXY_BODY_LIMIT,
      schema: {
        description:
          "Stream generated content using Gemini with specific agent",
        summary: "Stream generated content using Gemini (specific agent)",
        tags: ["LLM Proxy"],
        params: z.object({
          agentId: UuidIdSchema,
          model: z.string().describe("The model to use"),
        }),
        headers: Gemini.API.GenerateContentHeadersSchema,
        body: Gemini.API.GenerateContentRequestSchema,
        // Streaming responses don't have a schema
        response: ErrorResponsesSchema,
      },
    },
    async (request, reply) => {
      logger.debug(
        {
          url: request.url,
          agentId: request.params.agentId,
          model: request.params.model,
        },
        "[UnifiedProxy] Handling Gemini request (with agent, streaming)",
      );

      // Inject model and streaming flag into body for adapter
      const requestWithModel: GeminiRequestWithModel = {
        ...request.body,
        _model: request.params.model,
        _isStreaming: true,
      };

      return handleLLMProxy(
        requestWithModel,
        request,
        reply,
        geminiAdapterFactory,
      );
    },
  );
};

export default geminiProxyRoutes;

function createGeminiProxyPreHandler() {
  const authenticateGemini = createPassthroughAuthenticator("gemini");
  return async (request: FastifyRequest, reply: FastifyReply) => {
    // Read before the authenticator strips it: on Vertex AI, the virtual key
    // names the connection whose project and identity count tokens.
    const platformToken = config.llm.gemini.vertexAi.enabled
      ? presentedPlatformToken(request)
      : null;
    // Every request passes the platform check before anything below reads the
    // body or forwards it upstream. Google's SDKs send the key in
    // x-goog-api-key or ?key=; the authenticator reads a platform key there and
    // swaps it for the mapped Gemini key in x-goog-api-key.
    await authenticateGemini({
      request,
      agentId: (request.params as { agentId?: string } | undefined)?.agentId,
    });

    const urlPath = request.url.split("?")[0];
    if (
      request.method === "POST" &&
      (urlPath.includes(":generateContent") ||
        urlPath.includes(":streamGenerateContent"))
    ) {
      return reply.code(400).send({
        error: {
          code: 400,
          message: "generateContent requests should use the dedicated endpoint",
          status: "INVALID_ARGUMENT",
        },
      });
    }

    if (request.method === "POST") {
      // Native inference methods select the model in the path, including
      // image/video prediction and batch generation. Token counts and reads
      // of already-started operations do not start model execution.
      let decodedPath = urlPath;
      try {
        decodedPath = decodeURIComponent(urlPath);
      } catch {
        // Leave malformed paths for the provider's existing validation.
      }
      const modelMethod = decodedPath.match(/\/models\/([^/:]+):([^/:]+)\/?$/);
      if (
        modelMethod &&
        !["countTokens", "fetchPredictOperation"].includes(modelMethod[2])
      ) {
        await ModelModel.assertAvailable({
          provider: "gemini",
          modelId: modelMethod[1],
        });
      }
    }

    await cleanForwardedBody(request);

    // This route forwards to the Gemini API (AI Studio). On Vertex AI the
    // connection holds no key for it, so the request would reach a Google
    // service the deployment does not use, with no credential, and fail.
    // Serve token counts on Vertex AI instead, and refuse the rest here.
    if (
      config.llm.gemini.vertexAi.enabled &&
      !forwardsGoogleCredential(request)
    ) {
      const method = urlPath.match(/\/models\/([^/:]+):([^/:]+)\/?$/);
      if (request.method === "POST" && method?.[2] === "countTokens") {
        return countTokensOnVertex({
          request,
          reply,
          model: decodeURIComponent(method[1]),
          platformToken,
        });
      }
      return reply.code(400).send({
        error: {
          code: 400,
          message:
            "Gemini on Vertex AI serves generateContent, streamGenerateContent, countTokens and the OpenAI-compatible /embeddings route through the proxy. Other Gemini API methods are not available.",
          status: "FAILED_PRECONDITION",
        },
      });
    }
  };
}

/** Whether a forwarded request still carries a credential Google can read. */
function forwardsGoogleCredential(request: FastifyRequest): boolean {
  const url = request.raw.url ?? "";
  const query = url.includes("?") ? url.slice(url.indexOf("?") + 1) : "";
  return Boolean(
    request.raw.headers["x-goog-api-key"] ||
    request.raw.headers.authorization ||
    new URLSearchParams(query).get("key"),
  );
}

/** The platform credential a caller sent where Google's SDKs send a key. */
function presentedPlatformToken(request: FastifyRequest): string | null {
  const header = request.raw.headers["x-goog-api-key"];
  const bearer = request.raw.headers.authorization?.match(/^Bearer\s+(.+)$/i);
  const url = request.raw.url ?? "";
  const query = url.includes("?") ? url.slice(url.indexOf("?") + 1) : "";
  return (
    (typeof header === "string" ? header.trim() : null) ||
    bearer?.[1]?.trim() ||
    new URLSearchParams(query).get("key") ||
    null
  );
}

/**
 * countTokens on Vertex AI, with the Vertex AI settings of the connection the
 * virtual key maps (else the deployment's). Counting tokens is free and runs
 * no model, so it is not logged as an interaction.
 */
async function countTokensOnVertex(params: {
  request: FastifyRequest;
  reply: FastifyReply;
  model: string;
  platformToken: string | null;
}) {
  const { request, reply, model } = params;
  try {
    const body = (await readJsonBody(request)) as {
      contents?: unknown;
      generateContentRequest?: {
        contents?: unknown;
        systemInstruction?: unknown;
        tools?: unknown;
      };
    };
    const generate = body.generateContentRequest;
    const settings = await connectionVertexAiSettings(
      params.platformToken,
      model,
    );
    const client = createVertexClientForLocation(
      resolveVertexLocation(model, settings),
      "[GeminiCountTokens]",
      model,
      undefined,
      settings,
    );
    const counted = await client.models.countTokens({
      model,
      contents: (body.contents ?? generate?.contents ?? []) as never,
      ...(generate?.systemInstruction || generate?.tools
        ? {
            config: {
              systemInstruction: generate.systemInstruction as never,
              tools: generate.tools as never,
            },
          }
        : {}),
    });
    const { sdkHttpResponse: _http, ...response } =
      counted as typeof counted & {
        sdkHttpResponse?: unknown;
      };
    return reply.send(response);
  } catch (error) {
    const status =
      typeof (error as { status?: unknown }).status === "number"
        ? (error as { status: number }).status
        : 502;
    logger.warn({ err: error, model }, "[GeminiCountTokens] Vertex AI failed");
    return reply.code(status >= 400 && status <= 599 ? status : 502).send({
      error: {
        code: status,
        message:
          error instanceof CountTokensBodyError
            ? error.message
            : "Vertex AI could not count tokens for this request.",
        status:
          error instanceof CountTokensBodyError
            ? "INVALID_ARGUMENT"
            : "UNAVAILABLE",
      },
    });
  }
}

class CountTokensBodyError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Bytes of a countTokens body read; a larger one is refused. */
const COUNT_TOKENS_BODY_LIMIT = 20 * 1024 * 1024;

/**
 * The pass-through route leaves a body as Fastify's catch-all parser hands it
 * over: a stream, a buffer or a string. countTokens is answered here, so read
 * it as JSON.
 */
async function readJsonBody(request: FastifyRequest): Promise<unknown> {
  let body: unknown = request.body;
  if (
    body &&
    typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function"
  ) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of body as AsyncIterable<Buffer | string>) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > COUNT_TOKENS_BODY_LIMIT) {
        throw new CountTokensBodyError(413, "The request body is too large.");
      }
      chunks.push(bytes);
    }
    body = Buffer.concat(chunks);
  }
  if (Buffer.isBuffer(body) || typeof body === "string") {
    try {
      return JSON.parse(body.toString()) as unknown;
    } catch {
      throw new CountTokensBodyError(400, "The request body is not JSON.");
    }
  }
  return body ?? {};
}

async function connectionVertexAiSettings(
  platformToken: string | null,
  model: string,
) {
  if (!platformToken) return null;
  try {
    const { chatApiKeyId } = await validateVirtualApiKey({
      tokenValue: platformToken,
      expectedProvider: "gemini",
      expectedOrganizationId: null,
      requestedModel: model,
    });
    if (!chatApiKeyId) return null;
    return (
      (await LlmProviderApiKeyModel.findById(chatApiKeyId))?.vertexAiSettings ??
      null
    );
  } catch {
    // Not a virtual key (an identity provider or OAuth token): the
    // deployment's Vertex AI settings apply.
    return null;
  }
}

function stripArchestraHeaders(
  _request: unknown,
  headers: Record<string, string | string[] | undefined>,
): Record<string, string | string[] | undefined> {
  // Gemini builds its own header set instead of using the catch-all filter.
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) =>
        !name.toLowerCase().startsWith("x-archestra-") &&
        name.toLowerCase() !== "provider-api-key-id",
    ),
  );
}
