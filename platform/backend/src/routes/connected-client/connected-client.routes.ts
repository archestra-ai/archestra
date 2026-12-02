import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import config from "@/config";
import {
  disconnectClient,
  listConnectedClients,
} from "@/services/connected-client";
import { issueDisconnectReference } from "@/services/connection-disconnect-reference";
import {
  ApiError,
  ConnectedClientIdSchema,
  ConnectedClientSchema,
  constructResponseSchema,
  DeleteObjectResponseSchema,
} from "@/types";

const routes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/api/connected-clients",
    {
      schema: {
        operationId: RouteId.GetConnectedClients,
        description:
          "List the coding clients the signed-in user connected through the Connect page, from their redeemed setup tickets and, for clients the gateway can tell apart, their gateway sign-in.",
        tags: ["Connection Setups"],
        response: constructResponseSchema(z.array(ConnectedClientSchema)),
      },
    },
    async ({ organizationId, user }) =>
      listConnectedClients({ organizationId, userId: user.id }),
  );

  app.get(
    "/api/connected-clients/disconnect-reference",
    {
      schema: {
        operationId: RouteId.GetDisconnectReference,
        // Listed in the API reference once the docs for it ship.
        hide: true,
        description:
          "A reference for the signed-in user's cleanup prompt. Guardrails leave the first conversation of that user that presents it unchecked until it expires, so the cleanup can remove the gateway and the Guardrails helpers without depending on them. Only a browser session gets one: an API key or a service account cannot exempt a conversation.",
        tags: ["Connection Setups"],
        response: constructResponseSchema(
          z.object({
            reference: z.string(),
            expiresAt: z.string().datetime(),
          }),
        ),
      },
    },
    async ({ organizationId, user, authMethod }, reply) => {
      if (authMethod !== "session")
        throw new ApiError(
          403,
          "A disconnect reference is only issued to a signed-in browser session",
        );
      const { reference, expiresAt } = issueDisconnectReference({
        organizationId,
        userId: user.id,
        secret: config.auth.secret,
      });
      reply.header("Cache-Control", "no-store");
      return { reference, expiresAt: new Date(expiresAt).toISOString() };
    },
  );

  app.delete(
    "/api/connected-clients/:clientId",
    {
      schema: {
        operationId: RouteId.DisconnectConnectedClient,
        description:
          "Disconnect one of the signed-in user's coding clients: it leaves the connected list and the skill share links its setups created are revoked. Where the gateway can tell the client apart by its OAuth client (Claude Code, Amp), the user's tokens and consent for it are deleted too; other clients keep their gateway sign-in until it expires. Local client configuration is removed separately by /disconnect.md.",
        tags: ["Connection Setups"],
        params: z.object({ clientId: ConnectedClientIdSchema }),
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async ({ organizationId, user, params }) => {
      await disconnectClient({
        organizationId,
        userId: user.id,
        clientId: params.clientId,
        actorUserId: user.id,
      });
      return { success: true };
    },
  );
};

export default routes;
