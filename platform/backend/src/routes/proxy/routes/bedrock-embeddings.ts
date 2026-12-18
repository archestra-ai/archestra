import { RouteId } from "@archestra/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { BedrockClient } from "@/clients/bedrock-client";
import { isBedrockIamAuthEnabled } from "@/clients/bedrock-credentials";
import logger from "@/logging";
import { sanitizeForwardedRequest } from "@/openappa/request";
import {
  Bedrock,
  constructResponseSchema,
  OpenAi,
  UuidIdSchema,
} from "@/types";
import { clientDisconnectSignal } from "@/utils/client-disconnect-signal";
import { bedrockAdapterFactory } from "../adapters";
import {
  bedrockEmbeddingsAdapterFactory,
  bedrockNativeEmbeddingsAdapterFactory,
  isBedrockEmbeddingModel,
  toNativeEmbeddingRequest,
} from "../adapters/bedrock-embeddings";
import {
  EmbeddingWireResponseSchema,
  withEmbeddingEncoding,
} from "../adapters/embeddings-wire";
import { PROXY_API_PREFIX, PROXY_BODY_LIMIT } from "../common";
import { handleLLMProxy } from "../llm-proxy-handler";
import { removeMarkersFromBody } from "../utils/gateway-tool-declarations";
import {
  extractBearerToken,
  resolveProxyModelsApiKey,
} from "./proxy-model-listing";

const BEDROCK_PREFIX = `${PROXY_API_PREFIX}/bedrock`;

/** Bedrock CountTokens: a Converse or InvokeModel request to count. */
const CountTokensRequestSchema = z.object({
  input: z.union([
    z.object({ invokeModel: z.object({ body: z.string() }) }),
    z.object({
      converse: z.object({ messages: z.array(z.unknown()) }).passthrough(),
    }),
  ]),
});
const CountTokensResponseSchema = z.object({ inputTokens: z.number() });

/** Geography prefixes of cross-region inference profiles. */
const PROFILE_PREFIX = /^(?:us|us-gov|eu|apac|ap|jp|au|ca|global)\./;

/**
 * Embeddings and token counts on Amazon Bedrock: an OpenAI-shaped
 * `/embeddings` route, and Bedrock's own CountTokens.
 */
export const bedrockEmbeddingsRoutes: FastifyPluginAsyncZod = async (
  fastify,
) => {
  for (const withAgent of [false, true]) {
    const agentSegment = withAgent ? "/:agentId" : "";

    fastify.post(
      `${BEDROCK_PREFIX}${agentSegment}/embeddings`,
      {
        bodyLimit: PROXY_BODY_LIMIT,
        schema: {
          operationId: withAgent
            ? RouteId.BedrockEmbeddingsWithAgent
            : RouteId.BedrockEmbeddingsWithDefaultAgent,
          description: `Create embeddings with Amazon Bedrock (OpenAI embeddings format${withAgent ? ") for a specific agent" : ", default agent)"}. Serves Titan, Cohere Embed and Nova embedding models.`,
          tags: ["LLM Proxy"],
          ...(withAgent ? { params: z.object({ agentId: UuidIdSchema }) } : {}),
          body: OpenAi.API.EmbeddingRequestSchema,
          headers: Bedrock.API.ConverseHeadersSchema,
          response: constructResponseSchema(EmbeddingWireResponseSchema),
        },
      },
      async (request, reply) => {
        logger.debug(
          { url: request.url },
          "[UnifiedProxy] Handling Bedrock embeddings request",
        );
        return handleLLMProxy(
          request.body as OpenAi.Types.EmbeddingRequest,
          request,
          reply,
          withEmbeddingEncoding(
            bedrockEmbeddingsAdapterFactory,
            request.body.encoding_format,
          ),
        );
      },
    );

    fastify.post(
      `${BEDROCK_PREFIX}${agentSegment}/model/:modelId/count-tokens`,
      {
        bodyLimit: PROXY_BODY_LIMIT,
        schema: {
          operationId: withAgent
            ? RouteId.BedrockCountTokensWithAgentAndModel
            : RouteId.BedrockCountTokensWithDefaultAgentAndModel,
          description: `Count the input tokens of a Converse or InvokeModel request on Amazon Bedrock${withAgent ? " for a specific agent" : " (default agent)"}`,
          tags: ["LLM Proxy"],
          params: withAgent
            ? z.object({ agentId: UuidIdSchema, modelId: z.string() })
            : z.object({ modelId: z.string() }),
          body: CountTokensRequestSchema,
          headers: Bedrock.API.ConverseHeadersSchema,
          response: constructResponseSchema(CountTokensResponseSchema),
        },
      },
      async (request, reply) =>
        countTokens(
          request,
          reply,
          decodeURIComponent(request.params.modelId),
          (request.params as { agentId?: string }).agentId,
        ),
    );
  }
};

/**
 * InvokeModel on an embedding model takes the model family's own body, not
 * Anthropic Messages: a `preValidation` hook for the InvokeModel routes that
 * serves those requests before the Messages schema applies.
 */
export async function serveNativeEmbeddingInvoke(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const { modelId } = request.params as { modelId: string };
  if (!isBedrockEmbeddingModel(modelId)) return;
  const body = request.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return reply.code(400).send({
      message: "An embedding model's InvokeModel body must be a JSON object.",
    });
  }
  // The route's response schema is the Messages response; this one is the
  // model family's own.
  reply.serializer((payload: unknown) => JSON.stringify(payload));
  return handleLLMProxy(
    toNativeEmbeddingRequest(
      decodeURIComponent(modelId),
      body as Record<string, unknown>,
    ),
    request,
    reply,
    bedrockNativeEmbeddingsAdapterFactory,
  );
}

async function countTokens(
  request: FastifyRequest<{
    Body: z.infer<typeof CountTokensRequestSchema>;
  }>,
  reply: FastifyReply,
  modelId: string,
  agentId: string | undefined,
) {
  const { apiKey, baseUrl, providerApiKeyId } = await resolveProxyModelsApiKey({
    request,
    agentId,
    provider: "bedrock",
    token: extractBearerToken(request.headers.authorization),
    allowKeyless: isBedrockIamAuthEnabled(),
    requestedModel: modelId,
  });
  const client = bedrockAdapterFactory.createClient(apiKey || undefined, {
    source: "api",
    baseUrl,
    llmProviderApiKeyId: providerApiKeyId,
    abortSignal: clientDisconnectSignal({ request, reply }),
  }) as BedrockClient;
  try {
    // CountTokens names the foundation model, not an inference profile.
    return await client.countTokens(
      modelId.replace(PROFILE_PREFIX, ""),
      cleanCountTokensInput(request.body),
    );
  } catch (error) {
    const status = (error as { statusCode?: unknown }).statusCode;
    if (typeof status !== "number") throw error;
    // Bedrock's own error body, never SDK diagnostics or request headers.
    const upstream = (error as { responseBody?: unknown }).responseBody;
    return reply
      .code(status)
      .type("application/json")
      .send(
        typeof upstream === "string" && upstream.startsWith("{")
          ? upstream
          : JSON.stringify({ message: "Bedrock could not count tokens." }),
      );
  }
}

/**
 * The gateway's tool markers and OpenAPPA's provider-bound payloads never
 * reach Bedrock, as on the inference routes.
 */
function cleanCountTokensInput(
  body: z.infer<typeof CountTokensRequestSchema>,
): Record<string, unknown> {
  const input = structuredClone(body.input);
  if ("converse" in input) {
    removeMarkersFromBody(input.converse);
    sanitizeForwardedRequest(input.converse);
    return { input };
  }
  // The body is base64 on the wire, as the AWS SDKs send a blob. A caller
  // that sends the JSON text itself gets it encoded.
  const raw = input.invokeModel.body;
  const text = raw.trimStart().startsWith("{")
    ? raw
    : Buffer.from(raw, "base64").toString("utf8");
  let invokeBody: unknown;
  try {
    invokeBody = JSON.parse(text);
  } catch {
    return { input };
  }
  if (!invokeBody || typeof invokeBody !== "object") return { input };
  removeMarkersFromBody(invokeBody);
  sanitizeForwardedRequest(invokeBody);
  return {
    input: {
      invokeModel: {
        body: Buffer.from(JSON.stringify(invokeBody)).toString("base64"),
      },
    },
  };
}
