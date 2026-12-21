import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { myAiService } from "@/services/my-ai/my-ai";
import { sessionUploadService } from "@/services/session-upload";
import { constructResponseSchema } from "@/types";
import {
  MY_AI_INVENTORY_BODY_MAX,
  MyAiViewSchema,
  PutMyAiInventoryBodySchema,
  PutMyAiInventoryResponseSchema,
} from "@/types/my-ai";

/**
 * My AI: the MCP servers and skills in the coding harnesses on a person's
 * computer. The `archestra` program reports them with its device key
 * (`Authorization: Bearer`), like its session uploads, so that route is
 * public in the auth middleware and checks the key itself; it serves no page
 * and gets no built-in tool. The page reads the person's own report with
 * their session.
 */
const myAiRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.put(
    "/api/my-ai/inventory",
    {
      bodyLimit: MY_AI_INVENTORY_BODY_MAX,
      schema: {
        operationId: RouteId.PutMyAiInventory,
        hide: true,
        description:
          "Replace the MCP servers and skills the caller's computer reported. The caller's own skills are added to the skill marketplace; a skill that cannot be added is reported with its reason.",
        tags: ["Desktop Devices"],
        body: PutMyAiInventoryBodySchema,
        response: constructResponseSchema(PutMyAiInventoryResponseSchema),
      },
    },
    async (request, reply) => {
      const caller = await sessionUploadService.caller(
        request.headers.authorization,
      );
      return reply.send(
        await myAiService.putInventory({
          owner: caller.owner,
          body: request.body,
        }),
      );
    },
  );

  fastify.get(
    "/api/my-ai",
    {
      schema: {
        operationId: RouteId.GetMyAi,
        description:
          "The MCP servers and skills the caller's computer last reported, merged across harnesses, with notes on each server and what became of each skill in the marketplace",
        tags: ["Desktop Devices"],
        response: constructResponseSchema(MyAiViewSchema),
      },
    },
    async ({ organizationId, user }, reply) =>
      reply.send(await myAiService.view({ organizationId, userId: user.id })),
  );
};

export default myAiRoutes;
