import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { constructResponseSchema, UuidIdSchema } from "@/types/api";
import { relayUpstreamErrors } from "../batch/batch-core";
import {
  BedrockBatchCreateSchema,
  BedrockBatchSchema,
  createBedrockBatch,
  listBedrockBatches,
  retrieveBedrockBatch,
  stopBedrockBatch,
} from "../batch/bedrock-batch";
import { PROXY_API_PREFIX, PROXY_BODY_LIMIT } from "../common";

/**
 * Bedrock batch inference jobs, governed by the proxy: the model is checked,
 * limits apply to the whole job, and its usage is recorded once the job ends.
 * The paths are the ones the AWS SDK's Bedrock client calls.
 */
const bedrockBatchRoutes: FastifyPluginAsyncZod = async (fastify) => {
  for (const withAgent of [false, true]) {
    const prefix = `${PROXY_API_PREFIX}/bedrock${withAgent ? "/:agentId" : ""}`;
    const agentParams = withAgent ? { agentId: UuidIdSchema } : {};
    const jobParams = z.object({ ...agentParams, jobIdentifier: z.string() });
    const id = (name: string) =>
      RouteId[`${name}${withAgent ? "WithAgent" : ""}` as keyof typeof RouteId];
    const base = { bodyLimit: PROXY_BODY_LIMIT };
    const tags = ["LLM Proxy"];

    fastify.post(
      `${prefix}/model-invocation-job`,
      {
        ...base,
        schema: {
          tags,
          operationId: id("BedrockCreateBatchJob"),
          description:
            "Create a Bedrock batch inference job. The proxy reads the job's input in Amazon S3 to count its records, so the connection must sign in with AWS access keys or IAM that can read the input and output locations. The model must be available to the caller, each record counts as one request against request limits, and tokens and cost are recorded when the job ends.",
          ...(withAgent && { params: z.object(agentParams) }),
          body: BedrockBatchCreateSchema,
          response: constructResponseSchema(BedrockBatchSchema),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => createBedrockBatch(request, reply)),
    );
    fastify.get(
      `${prefix}/model-invocation-jobs`,
      {
        ...base,
        schema: {
          tags,
          operationId: id("BedrockListBatchJobs"),
          description:
            "List the Bedrock batch inference jobs the caller created through the proxy, newest first.",
          ...(withAgent && { params: z.object(agentParams) }),
          response: constructResponseSchema(
            z.object({
              invocationJobSummaries: z.array(z.unknown()),
              nextToken: z.string().optional(),
            }),
          ),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => listBedrockBatches(request, reply)),
    );
    fastify.get(
      `${prefix}/model-invocation-job/:jobIdentifier`,
      {
        ...base,
        schema: {
          tags,
          operationId: id("BedrockRetrieveBatchJob"),
          description:
            "Retrieve a Bedrock batch inference job the caller created, by its ARN or id.",
          params: jobParams,
          response: constructResponseSchema(BedrockBatchSchema),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => retrieveBedrockBatch(request, reply)),
    );
    fastify.post(
      `${prefix}/model-invocation-job/:jobIdentifier/stop`,
      {
        ...base,
        schema: {
          tags,
          operationId: id("BedrockStopBatchJob"),
          description:
            "Stop a Bedrock batch inference job. Records Bedrock already processed are still recorded and charged.",
          params: jobParams,
          response: constructResponseSchema(z.object({})),
        },
      },
      (request, reply) =>
        relayUpstreamErrors(reply, () => stopBedrockBatch(request, reply)),
    );
  }
};

export default bedrockBatchRoutes;
