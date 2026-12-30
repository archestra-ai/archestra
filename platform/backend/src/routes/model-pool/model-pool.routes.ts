import { RouteId, SupportedProvidersSchema } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { listChatModelPools } from "@/services/chat-model-pools";
import {
  createModelPool,
  deleteModelPool,
  listModelPools,
  updateModelPool,
} from "@/services/model-pool";
import {
  constructResponseSchema,
  ListedModelPoolSchema,
  ModelPoolInputSchema,
  ModelPoolWithHealthSchema,
} from "@/types";
import { withMemberHealth } from "../proxy/model-pool-failover";

const ModelPoolParamsSchema = z.object({ id: z.string().uuid() });

const modelPoolRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    "/api/model-pools",
    {
      schema: {
        operationId: RouteId.GetModelPools,
        description:
          "List the organization's model pools with their members, which members are benched after a failure, and which name a model their key does not list",
        tags: ["Model Pools"],
        response: constructResponseSchema(z.array(ModelPoolWithHealthSchema)),
      },
    },
    async ({ organizationId }, reply) => {
      return reply.send(
        await withMemberHealth(await listModelPools(organizationId)),
      );
    },
  );

  fastify.get(
    "/api/model-pools/available",
    {
      schema: {
        operationId: RouteId.GetAvailableModelPools,
        description:
          "List the model pools the current user can pick in chat: those with a member on a key the user may use",
        tags: ["Model Pools"],
        response: constructResponseSchema(
          z.array(
            z.object({
              id: z.string().uuid(),
              name: z.string(),
              providers: z.array(SupportedProvidersSchema),
            }),
          ),
        ),
      },
    },
    async ({ organizationId, user }, reply) =>
      reply.send(await listChatModelPools({ organizationId, userId: user.id })),
  );

  fastify.post(
    "/api/model-pools",
    {
      schema: {
        operationId: RouteId.CreateModelPool,
        description:
          "Create a model pool: a model name served by provider keys on any provider, each with its own model id, tried by priority and split by weight",
        tags: ["Model Pools"],
        body: ModelPoolInputSchema,
        response: constructResponseSchema(ListedModelPoolSchema),
      },
    },
    async ({ organizationId, user, body }, reply) => {
      return reply.send(
        await createModelPool({
          caller: { userId: user.id, organizationId },
          input: body,
        }),
      );
    },
  );

  fastify.put(
    "/api/model-pools/:id",
    {
      schema: {
        operationId: RouteId.UpdateModelPool,
        description: "Replace a model pool's settings and members",
        tags: ["Model Pools"],
        params: ModelPoolParamsSchema,
        body: ModelPoolInputSchema,
        response: constructResponseSchema(ListedModelPoolSchema),
      },
    },
    async ({ organizationId, user, params, body }, reply) => {
      return reply.send(
        await updateModelPool({
          caller: { userId: user.id, organizationId },
          id: params.id,
          input: body,
        }),
      );
    },
  );

  fastify.delete(
    "/api/model-pools/:id",
    {
      schema: {
        operationId: RouteId.DeleteModelPool,
        description: "Delete a model pool",
        tags: ["Model Pools"],
        params: ModelPoolParamsSchema,
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async ({ organizationId, params }, reply) => {
      await deleteModelPool({ organizationId, id: params.id });
      return reply.send({ success: true });
    },
  );
};

export default modelPoolRoutes;
