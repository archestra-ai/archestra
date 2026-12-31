import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { constructResponseSchema, UuidIdSchema } from "@/types/api";
import { BatchHandleSchema, relayUpstreamErrors } from "../batch/batch-core";
import {
  OpenAiBatchCreateSchema,
  OpenAiBatchListQuerySchema,
  OpenAiBatchSchema,
  openAiBatchHandlers,
} from "../batch/openai-batch";
import { PROXY_API_PREFIX, PROXY_BODY_LIMIT } from "../common";

const DISPLAY_NAME = { openai: "OpenAI", azure: "Azure" } as const;
const ROUTE_ID_PREFIX = { openai: "OpenAi", azure: "Azure" } as const;

/**
 * The Batch API of OpenAI or Azure, governed by the proxy: every request's
 * model is checked, limits apply to the whole batch, and its usage is recorded
 * once the batch ends.
 */
export function openAiBatchRoutes(
  provider: "openai" | "azure",
): FastifyPluginAsyncZod {
  return async (fastify) => {
    const handlers = openAiBatchHandlers(provider);
    const name = DISPLAY_NAME[provider];
    for (const withAgent of [false, true]) {
      const prefix = `${PROXY_API_PREFIX}/${provider}${withAgent ? "/:agentId" : ""}/batches`;
      const agentParams = withAgent ? { agentId: UuidIdSchema } : {};
      const batchParams = z.object({
        ...agentParams,
        batchId: BatchHandleSchema,
      });
      const id = (operation: string) =>
        RouteId[
          `${ROUTE_ID_PREFIX[provider]}${operation}${withAgent ? "WithAgent" : ""}` as keyof typeof RouteId
        ];
      const base = { bodyLimit: PROXY_BODY_LIMIT };
      const tags = ["LLM Proxy"];

      fastify.post(
        prefix,
        {
          ...base,
          schema: {
            tags,
            operationId: id("CreateBatch"),
            description: `Create a ${name} batch from an uploaded input file. Every request's model must be available to the caller, the batch counts as one request per line against request limits, and its tokens and cost are recorded when it ends. Requires a platform credential mapped to a stored ${name} account.`,
            ...(withAgent && { params: z.object(agentParams) }),
            body: OpenAiBatchCreateSchema,
            response: constructResponseSchema(OpenAiBatchSchema),
          },
        },
        (request, reply) =>
          relayUpstreamErrors(reply, () => handlers.create(request, reply)),
      );
      fastify.get(
        prefix,
        {
          ...base,
          schema: {
            tags,
            operationId: id("ListBatches"),
            description: `List the ${name} batches the caller created through the proxy, newest first.`,
            ...(withAgent && { params: z.object(agentParams) }),
            querystring: OpenAiBatchListQuerySchema,
            response: constructResponseSchema(
              z.object({
                object: z.literal("list"),
                data: z.array(OpenAiBatchSchema),
                first_id: z.string().nullable(),
                last_id: z.string().nullable(),
                has_more: z.boolean(),
              }),
            ),
          },
        },
        (request, reply) =>
          relayUpstreamErrors(reply, () => handlers.list(request, reply)),
      );
      fastify.get(
        `${prefix}/:batchId`,
        {
          ...base,
          schema: {
            tags,
            operationId: id("RetrieveBatch"),
            description: `Retrieve a ${name} batch the caller created.`,
            params: batchParams,
            response: constructResponseSchema(OpenAiBatchSchema),
          },
        },
        (request, reply) =>
          relayUpstreamErrors(reply, () => handlers.retrieve(request, reply)),
      );
      fastify.post(
        `${prefix}/:batchId/cancel`,
        {
          ...base,
          schema: {
            tags,
            operationId: id("CancelBatch"),
            description: `Cancel a ${name} batch. Requests the provider already processed are still recorded and charged.`,
            params: batchParams,
            response: constructResponseSchema(OpenAiBatchSchema),
          },
        },
        (request, reply) =>
          relayUpstreamErrors(reply, () => handlers.cancel(request, reply)),
      );
    }
  };
}
