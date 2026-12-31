import { CLAUDE_CODE_CLIENT_ID, RouteId } from "@archestra/shared";
import fastifyHttpProxy from "@fastify/http-proxy";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { isAnthropicKeylessAuthEnabled } from "@/clients/anthropic-keyless-auth";
import config from "@/config";
import logger from "@/logging";
import { fetchAnthropicModels } from "@/routes/chat/model-fetchers/anthropic";
import { claudeCodeToolTokenCountObserver } from "@/services/claude-code-tool-token-count";
import { Anthropic, constructResponseSchema, UuidIdSchema } from "@/types";
import { anthropicAdapterFactory } from "../adapters";
import {
  ANTHROPIC_SUBSCRIPTION_UPSTREAM,
  PROXY_API_PREFIX,
  PROXY_BODY_LIMIT,
} from "../common";
import {
  createPassthroughAuthenticator,
  getPassthroughUpstream,
} from "../llm-proxy-auth";
import { handleLLMProxy } from "../llm-proxy-handler";
import { passthroughReplyOptions } from "../passthrough-log";
import { getExternalAgentId } from "../utils/headers/external-agent-id";
import anthropicBatchRoutes from "./anthropic-batches";
import {
  AnthropicModelsHeadersSchema,
  AnthropicModelsListResponseSchema,
  appendClaudeContextVariants,
  extractAnthropicToken,
  listUsableModelPools,
  resolveProxyModelsApiKey,
  toAnthropicModelsList,
} from "./proxy-model-listing";
import { createProxyPreHandler } from "./proxy-prehandler";

function summarizeAnthropicRequestHeaders(headers: FastifyRequest["headers"]) {
  return {
    contentType: headers["content-type"],
    contentLength: headers["content-length"],
    anthropicVersion: headers["anthropic-version"],
    hasAuthorization: Boolean(headers.authorization),
    hasXApiKey: Boolean(headers["x-api-key"]),
  };
}

const anthropicProxyRoutes: FastifyPluginAsyncZod = async (fastify) => {
  const ANTHROPIC_PREFIX = `${PROXY_API_PREFIX}/anthropic`;
  const MESSAGES_SUFFIX = "/messages";
  const upstream = config.llm.anthropic.baseUrl;

  logger.debug("[UnifiedProxy] Registering unified Anthropic routes");

  const resolveUpstream = (request: object) =>
    getPassthroughUpstream(request, upstream);

  await fastify.register(fastifyHttpProxy, {
    upstream: "",
    prefix: ANTHROPIC_PREFIX,
    rewritePrefix: "",
    preHandler: createProxyPreHandler({
      apiPrefix: ANTHROPIC_PREFIX,
      endpointSuffix: MESSAGES_SUFFIX,
      upstream,
      resolveUpstream,
      providerName: "Anthropic",
      // A virtual key whose Anthropic key has its own base URL (an
      // Anthropic-compatible endpoint) sends pass-through calls such as
      // count_tokens there, as the messages route does.
      authenticate: createPassthroughAuthenticator("anthropic", {
        upstreamFollowsKey: true,
      }),
      logProvider: "anthropic",
      rewritePrefix: "",
      beforeCleanBody: async (request, body) => {
        if (
          request.method === "POST" &&
          getExternalAgentId(request.headers) === CLAUDE_CODE_CLIENT_ID &&
          request.url.split("?")[0] ===
            `${ANTHROPIC_PREFIX}/v1/messages/count_tokens` &&
          // Counts are kept for Anthropic's own tokenizer: a key's own
          // Anthropic-compatible endpoint counts for another model.
          [upstream, ANTHROPIC_SUBSCRIPTION_UPSTREAM].includes(
            resolveUpstream(request),
          )
        ) {
          await claudeCodeToolTokenCountObserver.prepare(
            request,
            body,
            upstream,
          );
        }
      },
      skipErrorResponse: {
        type: "error",
        error: {
          type: "invalid_request_error",
          message:
            "Messages requests should use the dedicated endpoint: POST /v1/anthropic/v1/messages",
        },
      },
    }),
    replyOptions: {
      ...passthroughReplyOptions(claudeCodeToolTokenCountObserver.onResponse),
      getUpstream: (request) => resolveUpstream(request),
    },
  });

  /**
   * Anthropic SDK standard format (with /v1 prefix)
   * No agentId is provided -- agent is created/fetched based on the user-agent header
   */
  fastify.post(
    `${ANTHROPIC_PREFIX}/v1${MESSAGES_SUFFIX}`,
    {
      bodyLimit: PROXY_BODY_LIMIT,
      schema: {
        operationId: RouteId.AnthropicMessagesWithDefaultAgent,
        description: "Send a message to Anthropic using the default agent",
        tags: ["LLM Proxy"],
        body: Anthropic.API.MessagesRequestSchema,
        headers: Anthropic.API.MessagesHeadersSchema,
        response: constructResponseSchema(
          Anthropic.API.MessagesResponseWireSchema,
        ),
      },
    },
    async (request, reply) => {
      logger.info(
        {
          url: request.url,
          headers: summarizeAnthropicRequestHeaders(request.headers),
          bodyKeys: Object.keys(request.body || {}),
        },
        "[UnifiedProxy] Handling Anthropic request (default agent)",
      );
      return handleLLMProxy(
        request.body,
        request,
        reply,
        anthropicAdapterFactory,
      );
    },
  );

  /**
   * Anthropic SDK standard format (with /v1 prefix)
   * An agentId is provided -- agent is fetched based on the agentId
   *
   * NOTE: this is really only needed for n8n compatibility...
   */
  fastify.post(
    `${ANTHROPIC_PREFIX}/:agentId/v1${MESSAGES_SUFFIX}`,
    {
      bodyLimit: PROXY_BODY_LIMIT,
      schema: {
        operationId: RouteId.AnthropicMessagesWithAgent,
        description:
          "Send a message to Anthropic using a specific agent (n8n URL format)",
        tags: ["LLM Proxy"],
        params: z.object({
          agentId: UuidIdSchema,
        }),
        body: Anthropic.API.MessagesRequestSchema,
        headers: Anthropic.API.MessagesHeadersSchema,
        response: constructResponseSchema(
          Anthropic.API.MessagesResponseWireSchema,
        ),
      },
    },
    async (request, reply) => {
      logger.info(
        {
          url: request.url,
          agentId: request.params.agentId,
          headers: summarizeAnthropicRequestHeaders(request.headers),
          bodyKeys: Object.keys(request.body || {}),
        },
        "[UnifiedProxy] Handling Anthropic request (with agent)",
      );
      return handleLLMProxy(
        request.body,
        request,
        reply,
        anthropicAdapterFactory,
      );
    },
  );

  /**
   * Lists Anthropic models for a virtual or raw key. A dedicated route is
   * needed so it takes precedence over this prefix's catch-all http-proxy,
   * which would otherwise forward an `arch_*` key to api.anthropic.com
   * unresolved and 401. Returns Anthropic's native models shape.
   */
  async function handleListModels(
    request: FastifyRequest,
    agentId: string | undefined,
  ) {
    const { apiKey, baseUrl, extraHeaders, modelPoolCaller } =
      await resolveProxyModelsApiKey({
        request,
        agentId,
        provider: "anthropic",
        token: extractAnthropicToken(request.headers),
        allowKeyless: isAnthropicKeylessAuthEnabled(),
        allowModelPool: true,
      });
    // A caller without an Anthropic key reaches Claude through its pools.
    if (modelPoolCaller) {
      return toAnthropicModelsList(
        await listUsableModelPools({ ...modelPoolCaller, wire: "anthropic" }),
      );
    }
    logger.debug({ agentId }, "[UnifiedProxy] Listing Anthropic models");
    return toAnthropicModelsList(
      await appendClaudeContextVariants(
        await fetchAnthropicModels(apiKey, baseUrl, extraHeaders),
      ),
    );
  }

  fastify.get(
    `${ANTHROPIC_PREFIX}/v1/models`,
    {
      schema: {
        operationId: RouteId.AnthropicListModelsWithDefaultAgent,
        description: "List Anthropic models (default agent)",
        tags: ["LLM Proxy"],
        headers: AnthropicModelsHeadersSchema,
        response: constructResponseSchema(AnthropicModelsListResponseSchema),
      },
    },
    async (request) => handleListModels(request, undefined),
  );

  fastify.get(
    `${ANTHROPIC_PREFIX}/:agentId/v1/models`,
    {
      schema: {
        operationId: RouteId.AnthropicListModelsWithAgent,
        description: "List Anthropic models (specific agent)",
        tags: ["LLM Proxy"],
        params: z.object({ agentId: UuidIdSchema }),
        headers: AnthropicModelsHeadersSchema,
        response: constructResponseSchema(AnthropicModelsListResponseSchema),
      },
    },
    async (request) => handleListModels(request, request.params.agentId),
  );

  // Codegen registers them so the API reference lists them.
  if (config.llmProxy.batchEnabled || config.codegenMode)
    await fastify.register(anthropicBatchRoutes);
};

export default anthropicProxyRoutes;
