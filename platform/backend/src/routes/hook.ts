import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { createHook, deleteHook, listHooks, updateHook } from "@/services/hook";
import {
  constructResponseSchema,
  DeleteObjectResponseSchema,
  InsertHookFileSchema,
  SelectHookFileSchema,
  UpdateHookFileSchema,
  UuidIdSchema,
} from "@/types";

// ===  Public Plugin ===

const hookRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    "/api/hooks",
    {
      schema: {
        operationId: RouteId.GetHooks,
        description: "List hook files for an agent",
        tags: ["Hooks"],
        querystring: z.object({
          agentId: UuidIdSchema,
        }),
        response: constructResponseSchema(z.array(SelectHookFileSchema)),
      },
    },
    async ({ query: { agentId }, organizationId, user }, reply) => {
      return reply
        .status(200)
        .send(await listHooks({ agentId, organizationId, userId: user.id }));
    },
  );

  fastify.post(
    "/api/hooks",
    {
      schema: {
        operationId: RouteId.CreateHook,
        description: "Create a new hook file for an agent",
        tags: ["Hooks"],
        body: InsertHookFileSchema.omit({ organizationId: true }),
        response: constructResponseSchema(SelectHookFileSchema),
      },
    },
    async ({ body, organizationId, user }, reply) => {
      return reply.send(
        await createHook({ hook: body, organizationId, userId: user.id }),
      );
    },
  );

  fastify.put(
    "/api/hooks/:id",
    {
      schema: {
        operationId: RouteId.UpdateHook,
        description: "Update an existing hook file",
        tags: ["Hooks"],
        params: z.object({
          id: UuidIdSchema,
        }),
        body: UpdateHookFileSchema.superRefine((data, ctx) => {
          if (Object.keys(data).length === 0) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: "At least one field must be provided",
            });
          }
        }),
        response: constructResponseSchema(SelectHookFileSchema),
      },
    },
    async ({ params: { id }, body, organizationId, user }, reply) => {
      return reply.send(
        await updateHook({
          id,
          changes: body,
          organizationId,
          userId: user.id,
        }),
      );
    },
  );

  fastify.delete(
    "/api/hooks/:id",
    {
      schema: {
        operationId: RouteId.DeleteHook,
        description: "Delete a hook file",
        tags: ["Hooks"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async ({ params: { id }, organizationId, user }, reply) => {
      await deleteHook({ id, organizationId, userId: user.id });
      return reply.send({ success: true });
    },
  );
};

export default hookRoutes;

// === Internal Helpers ===
