import { RouteId } from "@archestra/shared";
import fastifyHttpProxy from "@fastify/http-proxy";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import config from "@/config";
import logger from "@/logging";
import ModelModel from "@/models/model";
import { ThroughputError } from "@/services/llm-throughput";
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
import { createPassthroughAuthenticator } from "../llm-proxy-auth";
import { handleLLMProxy } from "../llm-proxy-handler";
import {
  beginPassthroughLog,
  notePassthroughRequestBody,
  passthroughReplyOptions,
} from "../passthrough-log";
import geminiBatchRoutes from "./gemini-batches";
import {
  isVertexServedMethod,
  serveGeminiMethodOnVertex,
  serveVertexOperation,
  vertexOperationName,
} from "./gemini-vertex-methods";
import {
  assertPassthroughWithinLimits,
  cleanForwardedBody,
} from "./proxy-prehandler";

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
    preHandler: createGeminiProxyPreHandler(API_PREFIX),
    replyOptions: {
      rewriteRequestHeaders: stripArchestraHeaders,
      ...passthroughReplyOptions(),
    },
  });

  await fastify.register(fastifyHttpProxy, {
    upstream: config.llm.gemini.baseUrl,
    prefix: `${API_PREFIX}/:agentId/v1beta`,
    rewritePrefix: "/v1beta",
    preHandler: createGeminiProxyPreHandler(API_PREFIX),
    replyOptions: {
      rewriteRequestHeaders: stripArchestraHeaders,
      ...passthroughReplyOptions(),
    },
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

  // Codegen registers them so the API reference lists them.
  if (config.llmProxy.batchEnabled || config.codegenMode)
    await fastify.register(geminiBatchRoutes);
};

export default geminiProxyRoutes;

/**
 * The pass-through routes' preHandler. Every call is authenticated, held to
 * the caller's limits and logged as a `gemini:passthrough` interaction; on
 * Vertex AI the methods `gemini-vertex-methods` names are answered there.
 */
function createGeminiProxyPreHandler(apiPrefix: string) {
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
    const identity = await authenticateGemini({
      request,
      agentId: (request.params as { agentId?: string } | undefined)?.agentId,
    });
    beginPassthroughLog(request, {
      provider: "gemini",
      identity,
      pathAndQuery: loggedPathAndQuery(request.url, apiPrefix),
    });

    const urlPath = request.url.split("?")[0];
    if (
      config.llmProxy.batchEnabled &&
      // Google decodes the path it is sent, so match what it would see.
      (/\/batches(?:[/:]|$)/.test(safeDecode(urlPath)) ||
        /:(?:batchGenerateContent|asyncBatchEmbedContent)\/?$/.test(
          safeDecode(urlPath),
        ))
    ) {
      // Batch routes check and meter a batch; forwarding the call here would
      // run it unchecked. Only a misspelled path or an unsupported batch
      // method (embedding batches) reaches this point.
      return reply.code(404).send({
        error: {
          code: 404,
          message: `Gemini batch requests are served only on this proxy's batch endpoints; ${request.method} ${urlPath} is not one of them.`,
          status: "NOT_FOUND",
        },
      });
    }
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

    try {
      await assertPassthroughWithinLimits({
        request,
        identity,
        provider: "gemini",
      });
    } catch (error) {
      if (!(error instanceof ThroughputError)) throw error;
      return reply.code(error.status).send({
        error: {
          code: error.status,
          message: error.message,
          status: error.code,
        },
      });
    }

    await cleanForwardedBody(request, async (forwarded, body) => {
      notePassthroughRequestBody(forwarded, body);
    });

    // This route forwards to the Gemini API (AI Studio). On Vertex AI the
    // connection holds no key for it, so the request would reach a Google
    // service the deployment does not use, with no credential, and fail.
    // Serve the methods Vertex AI has instead, and refuse the rest here.
    if (
      config.llm.gemini.vertexAi.enabled &&
      !forwardsGoogleCredential(request)
    ) {
      const method = urlPath.match(/\/models\/([^/:]+):([^/:]+)\/?$/);
      if (
        request.method === "POST" &&
        method &&
        isVertexServedMethod(method[2])
      ) {
        return serveGeminiMethodOnVertex({
          request,
          reply,
          model: safeDecode(method[1]),
          method: method[2],
          platformToken,
        });
      }
      const operationName =
        request.method === "GET" ? vertexOperationName(urlPath) : null;
      if (operationName) {
        return serveVertexOperation({
          request,
          reply,
          operationName,
          platformToken,
        });
      }
      return reply.code(400).send({
        error: {
          code: 400,
          message:
            "Gemini on Vertex AI serves generateContent, streamGenerateContent, countTokens, embedContent, batchEmbedContents, predict, predictLongRunning and operation reads through the proxy, and the OpenAI-compatible /embeddings route. Other Gemini API methods are not available.",
          status: "FAILED_PRECONDITION",
        },
      });
    }
  };
}

/**
 * The upstream path and query a call is logged under: without the API prefix
 * or agent id, and without a `key` parameter, which can hold a Google key.
 */
function loggedPathAndQuery(url: string, apiPrefix: string): string {
  const relative = url
    .slice(url.startsWith(apiPrefix) ? apiPrefix.length : 0)
    .replace(
      /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/)/i,
      "",
    );
  const [path, query = ""] = relative.split(/\?(.*)/s, 2);
  const params = new URLSearchParams(query);
  params.delete("key");
  const kept = params.toString();
  return kept ? `${path}?${kept}` : path;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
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
