import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { constructResponseSchema, UuidIdSchema } from "@/types/api";
import { BatchHandleSchema, relayUpstreamErrors } from "../batch/batch-core";
import {
  cancelGeminiBatch,
  createGeminiBatch,
  deleteGeminiBatch,
  GeminiBatchCreateSchema,
  GeminiBatchListQuerySchema,
  GeminiBatchSchema,
  listGeminiBatches,
  retrieveGeminiBatch,
} from "../batch/gemini-batch";
import {
  cancelVertexBatch,
  createVertexBatch,
  deleteVertexBatch,
  listVertexBatches,
  retrieveVertexBatch,
  VertexBatchCreateSchema,
  VertexBatchParamsSchema,
  VertexBatchSchema,
} from "../batch/vertex-batch";
import { PROXY_API_PREFIX, PROXY_BODY_LIMIT } from "../common";

/**
 * Gemini batches, governed by the proxy: the model is checked, limits apply
 * to the whole batch, and its usage is recorded once the batch ends. With a
 * Gemini API key these are the Gemini API's batches; when Gemini runs on
 * Vertex AI they are Vertex AI's batch prediction jobs, on Vertex AI's paths.
 */
const geminiBatchRoutes: FastifyPluginAsyncZod = async (fastify) => {
  for (const withAgent of [false, true]) {
    const prefix = `${PROXY_API_PREFIX}/gemini${withAgent ? "/:agentId" : ""}/v1beta`;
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
      `${prefix}/models/:model(^.+$)::batchGenerateContent`,
      {
        ...base,
        schema: {
          tags,
          operationId: id("GeminiCreateBatch"),
          description:
            "Create a Gemini batch from inline requests. The model must be available to the caller, the batch counts as one request per inline request against request limits, and its tokens and cost are recorded when it ends. Requires a platform credential mapped to a stored Gemini connection.",
          params: z.object({ ...agentParams, model: z.string() }),
          body: GeminiBatchCreateSchema,
          response: constructResponseSchema(GeminiBatchSchema),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => createGeminiBatch(request, reply)),
    );
    fastify.get(
      `${prefix}/batches`,
      {
        ...base,
        schema: {
          tags,
          operationId: id("GeminiListBatches"),
          description:
            "List the Gemini batches the caller created through the proxy, newest first.",
          ...(withAgent && { params: z.object(agentParams) }),
          querystring: GeminiBatchListQuerySchema,
          response: constructResponseSchema(
            z.object({
              operations: z.array(GeminiBatchSchema),
              nextPageToken: z.string().optional(),
            }),
          ),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => listGeminiBatches(request, reply)),
    );
    fastify.get(
      `${prefix}/batches/:batchId`,
      {
        ...base,
        schema: {
          tags,
          operationId: id("GeminiRetrieveBatch"),
          description:
            "Retrieve a Gemini batch the caller created. A finished batch carries its results.",
          params: batchParams,
          response: constructResponseSchema(GeminiBatchSchema),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => retrieveGeminiBatch(request, reply)),
    );
    fastify.post(
      `${prefix}/batches/:batchId::cancel`,
      {
        ...base,
        schema: {
          tags,
          operationId: id("GeminiCancelBatch"),
          description:
            "Cancel a Gemini batch. Requests Google already processed are still recorded and charged.",
          params: batchParams,
          response: constructResponseSchema(z.object({})),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => cancelGeminiBatch(request, reply)),
    );
    fastify.delete(
      `${prefix}/batches/:batchId`,
      {
        ...base,
        schema: {
          tags,
          operationId: id("GeminiDeleteBatch"),
          description:
            "Delete an ended Gemini batch and its results, once its usage has been recorded.",
          params: batchParams,
          response: constructResponseSchema(z.object({})),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => deleteGeminiBatch(request, reply)),
    );

    const jobs = `${PROXY_API_PREFIX}/gemini${withAgent ? "/:agentId" : ""}/:apiVersion(^v1(?:beta1)?$)/projects/:project/locations/:location/batchPredictionJobs`;
    const jobsParams = VertexBatchParamsSchema.extend(agentParams);
    const jobParams = jobsParams.extend({ jobId: z.string() });
    fastify.post(
      jobs,
      {
        ...base,
        schema: {
          tags,
          operationId: id("VertexCreateBatchJob"),
          description:
            "Create a Vertex AI batch prediction job for a Google model. The proxy reads the job's input in Cloud Storage to count its requests, so the connection's Google identity must be able to read the input and output locations. The model must be available to the caller, each request counts against request limits, and tokens and cost are recorded when the job ends.",
          params: jobsParams,
          body: VertexBatchCreateSchema,
          response: constructResponseSchema(VertexBatchSchema),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => createVertexBatch(request, reply)),
    );
    fastify.get(
      jobs,
      {
        ...base,
        schema: {
          tags,
          operationId: id("VertexListBatchJobs"),
          description:
            "List the Vertex AI batch prediction jobs the caller created through the proxy, newest first.",
          params: jobsParams,
          response: constructResponseSchema(
            z.object({
              batchPredictionJobs: z.array(VertexBatchSchema),
              nextPageToken: z.string().optional(),
            }),
          ),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => listVertexBatches(request, reply)),
    );
    fastify.get(
      `${jobs}/:jobId`,
      {
        ...base,
        schema: {
          tags,
          operationId: id("VertexRetrieveBatchJob"),
          description:
            "Retrieve a Vertex AI batch prediction job the caller created.",
          params: jobParams,
          response: constructResponseSchema(VertexBatchSchema),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => retrieveVertexBatch(request, reply)),
    );
    fastify.post(
      `${jobs}/:jobId::cancel`,
      {
        ...base,
        schema: {
          tags,
          operationId: id("VertexCancelBatchJob"),
          description:
            "Cancel a Vertex AI batch prediction job. Requests Google already processed are still recorded and charged.",
          params: jobParams,
          response: constructResponseSchema(z.object({})),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => cancelVertexBatch(request, reply)),
    );
    fastify.delete(
      `${jobs}/:jobId`,
      {
        ...base,
        schema: {
          tags,
          operationId: id("VertexDeleteBatchJob"),
          description:
            "Delete a finished Vertex AI batch prediction job, once its usage has been recorded.",
          params: jobParams,
          response: constructResponseSchema(z.looseObject({})),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => deleteVertexBatch(request, reply)),
    );
  }
};

export default geminiBatchRoutes;
