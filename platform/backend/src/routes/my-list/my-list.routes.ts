import { MyListResourceSchema, RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { getMyList, setInMyList } from "@/services/my-list";
import { constructResponseSchema } from "@/types";
import { MyListItemSchema } from "@/types/my-list";

const myListRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    "/api/my-list",
    {
      schema: {
        operationId: RouteId.GetMyList,
        description:
          "The agents, skills and MCP servers other people share that are in the signed-in user's list, and those suggested to them that they haven't answered. What the user created is in their list too and isn't repeated here.",
        tags: ["My list"],
        response: constructResponseSchema(z.array(MyListItemSchema)),
      },
    },
    async ({ user, organizationId }, reply) =>
      reply.send(await getMyList({ userId: user.id, organizationId })),
  );

  fastify.put(
    "/api/my-list/:resource/:id",
    {
      schema: {
        operationId: RouteId.UpdateMyListItem,
        description:
          "Add a shared object to the signed-in user's list, or remove it. Removing also dismisses a suggestion. Personal: nobody else's list changes. A required object can't be removed.",
        tags: ["My list"],
        params: z.object({
          resource: MyListResourceSchema,
          id: z.string().uuid(),
        }),
        body: z.object({ inList: z.boolean() }),
        response: constructResponseSchema(z.array(MyListItemSchema)),
      },
    },
    async ({ params, body, user, organizationId }, reply) => {
      const caller = { userId: user.id, organizationId };
      await setInMyList({ ...caller, ...params, ...body });
      return reply.send(await getMyList(caller));
    },
  );
};

export default myListRoutes;
