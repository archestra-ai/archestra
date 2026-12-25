import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { listConnectedClients } from "@/services/connected-client";
import { ConnectedClientsSchema, constructResponseSchema } from "@/types";

const routes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/api/connected-clients",
    {
      schema: {
        operationId: RouteId.GetConnectedClients,
        description:
          "What the signed-in user connected: whether the archestra app is signed in for them, and their coding clients, from their redeemed setups and, for clients the gateway can tell apart, their gateway sign-in.",
        tags: ["Connection Setups"],
        querystring: z.object({
          lastSeen: z
            .literal("omit")
            .optional()
            .describe(
              "Set to `omit` to leave out when each client was last seen: `lastSeenAt` is then null for all of them. That part reads a month of the user's traffic and can be slow.",
            ),
        }),
        response: constructResponseSchema(ConnectedClientsSchema),
      },
    },
    async ({ organizationId, user, query }) =>
      listConnectedClients({
        organizationId,
        userId: user.id,
        lastSeen: query.lastSeen,
      }),
  );
};

export default routes;
