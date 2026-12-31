import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { constructResponseSchema, UuidIdSchema } from "@/types/api";
import {
  AnthropicBatchCreateSchema,
  AnthropicBatchListQuerySchema,
  AnthropicBatchSchema,
  anthropicBatchResults,
  cancelAnthropicBatch,
  createAnthropicBatch,
  deleteAnthropicBatch,
  listAnthropicBatches,
  retrieveAnthropicBatch,
} from "../batch/anthropic-batch";
import { BatchHandleSchema, relayUpstreamErrors } from "../batch/batch-core";
import { PROXY_API_PREFIX, PROXY_BODY_LIMIT } from "../common";

/**
 * Anthropic Message Batches, governed by the proxy: every request's model is
 * checked, limits apply to the whole batch, and its usage is recorded once
 * the batch ends.
 */
const anthropicBatchRoutes: FastifyPluginAsyncZod = async (fastify) => {
  for (const withAgent of [false, true]) {
    const prefix = `${PROXY_API_PREFIX}/anthropic${withAgent ? "/:agentId" : ""}/v1/messages/batches`;
    const agentParams = withAgent ? { agentId: UuidIdSchema } : {};
    const batchParams = z.object({
      ...agentParams,
      batchId: BatchHandleSchema,
    });
    const id = (name: string) =>
      RouteId[`${name}${withAgent ? "WithAgent" : ""}` as keyof typeof RouteId];
    const base = { bodyLimit: PROXY_BODY_LIMIT };
    const tags = ["LLM Proxy"];

    fastify.post(
      prefix,
      {
        ...base,
        schema: {
          tags,
          operationId: id("AnthropicCreateMessageBatch"),
          description:
            "Create an Anthropic message batch. Every request's model must be available to the caller, the batch counts as one request per item against request limits, and its tokens and cost are recorded when it ends. Requires a virtual key mapped to a stored Anthropic key.",
          ...(withAgent && { params: z.object(agentParams) }),
          body: AnthropicBatchCreateSchema,
          response: constructResponseSchema(AnthropicBatchSchema),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => createAnthropicBatch(request, reply)),
    );
    fastify.get(
      prefix,
      {
        ...base,
        schema: {
          tags,
          operationId: id("AnthropicListMessageBatches"),
          description:
            "List the message batches the caller created through the proxy, newest first.",
          ...(withAgent && { params: z.object(agentParams) }),
          querystring: AnthropicBatchListQuerySchema,
          response: constructResponseSchema(
            z.object({
              data: z.array(AnthropicBatchSchema),
              has_more: z.boolean(),
              first_id: z.string().nullable(),
              last_id: z.string().nullable(),
            }),
          ),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => listAnthropicBatches(request, reply)),
    );
    fastify.get(
      `${prefix}/:batchId`,
      {
        ...base,
        schema: {
          tags,
          operationId: id("AnthropicRetrieveMessageBatch"),
          description: "Retrieve a message batch the caller created.",
          params: batchParams,
          response: constructResponseSchema(AnthropicBatchSchema),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () =>
          retrieveAnthropicBatch(request, reply),
        ),
    );
    fastify.get(
      `${prefix}/:batchId/results`,
      {
        ...base,
        schema: {
          tags,
          operationId: id("AnthropicMessageBatchResults"),
          description:
            "Stream the results of an ended message batch as JSON Lines.",
          params: batchParams,
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => anthropicBatchResults(request, reply)),
    );
    fastify.post(
      `${prefix}/:batchId/cancel`,
      {
        ...base,
        schema: {
          tags,
          operationId: id("AnthropicCancelMessageBatch"),
          description:
            "Cancel a message batch. Requests Anthropic already processed are still recorded and charged.",
          params: batchParams,
          response: constructResponseSchema(AnthropicBatchSchema),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => cancelAnthropicBatch(request, reply)),
    );
    fastify.delete(
      `${prefix}/:batchId`,
      {
        ...base,
        schema: {
          tags,
          operationId: id("AnthropicDeleteMessageBatch"),
          description:
            "Delete an ended message batch and its results, once its usage has been recorded.",
          params: batchParams,
          response: constructResponseSchema(
            z.object({
              id: z.string(),
              type: z.literal("message_batch_deleted"),
            }),
          ),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => deleteAnthropicBatch(request, reply)),
    );
  }
};

export default anthropicBatchRoutes;
