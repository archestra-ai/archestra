import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  listConnectedDevices,
  revokeConnectedDevice,
} from "@/services/connected-device";
import {
  ApiError,
  ConnectedDeviceSchema,
  constructResponseSchema,
} from "@/types";

/**
 * The computers the `archestra` app is signed in on for the signed-in user.
 * One sign-in covers the agents the app connected on a computer, the MCP
 * servers it runs there and its session uploads, and one revocation ends
 * all of it.
 */
const routes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/api/connected-devices",
    {
      schema: {
        operationId: RouteId.GetConnectedDevices,
        description:
          "The computers the archestra app is signed in on for the signed-in user, each with the agents it connected, whether it is online, its version and its MCP servers.",
        tags: ["Connection Setups"],
        response: constructResponseSchema(z.array(ConnectedDeviceSchema)),
      },
    },
    async ({ organizationId, user }) =>
      listConnectedDevices({ organizationId, userId: user.id }),
  );

  app.delete(
    "/api/connected-devices/:id",
    {
      schema: {
        operationId: RouteId.RevokeConnectedDevice,
        description:
          "Revoke one computer of the signed-in user: the sign-in of the archestra app on it ends, with the setups of its agents, its MCP servers and its session uploads.",
        tags: ["Connection Setups"],
        params: z.object({ id: z.string().uuid() }),
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async (request) => {
      const revoked = await revokeConnectedDevice({
        id: request.params.id,
        organizationId: request.organizationId,
        userId: request.user.id,
      });
      if (!revoked) {
        throw new ApiError(404, "Device not found");
      }
      return { success: true };
    },
  );
};

export default routes;
