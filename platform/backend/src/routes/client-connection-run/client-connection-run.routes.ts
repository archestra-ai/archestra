import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { isRateLimited } from "@/agents/utils";
import { CacheKey } from "@/cache-manager";
import { clientConnectionRunService } from "@/services/client-connection-run";
import { ApiError, constructResponseSchema } from "@/types";
import {
  ConnectRunIdSchema,
  ConnectRunSchema,
  StartConnectRunSchema,
} from "@/types/client-connection-run";
import { ConnectionSetupClientIdSchema } from "@/types/connection-setup";

/**
 * Connect runs: the Connect page's click, which the `archestra` program
 * names to the server. The page makes and reads its runs; the program takes
 * one with no session. See `services/client-connection-run.ts`.
 */
const routes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "/api/client-connections/runs",
    {
      schema: {
        operationId: RouteId.StartClientConnectionRun,
        tags: ["Connection Setups"],
        description:
          "Makes a connect run for the Connect page's click: a short-lived id that the archestra program takes from the page's link or download, so that the page can show the connect as it goes. It never replaces the approval.",
        body: StartConnectRunSchema,
        response: constructResponseSchema(
          z.object({ id: ConnectRunIdSchema, expiresAt: z.string() }),
        ),
      },
    },
    async (request, reply) => {
      await rateLimit({
        subject: request.user.id,
        action: "run",
        maxRequests: 20,
      });
      reply.header("Cache-Control", "no-store");
      return clientConnectionRunService.start({
        ...request.body,
        userId: request.user.id,
        organizationId: request.organizationId,
      });
    },
  );

  app.post(
    "/api/client-connections/runs/take",
    {
      schema: {
        operationId: RouteId.TakeClientConnectionRun,
        tags: ["Connection Setups"],
        description:
          "The archestra program takes the connect run that a link or a download named, once, and learns its app. 409: already taken; 410: expired.",
        body: z.object({ run: ConnectRunIdSchema }),
        response: constructResponseSchema(
          z.object({ clientId: ConnectionSetupClientIdSchema }),
        ),
      },
    },
    async (request, reply) => {
      await rateLimit({
        subject: request.ip,
        action: "take",
        maxRequests: 30,
      });
      reply.header("Cache-Control", "no-store");
      return clientConnectionRunService.take(request.body.run);
    },
  );

  app.get(
    "/api/client-connections/runs/:id",
    {
      schema: {
        operationId: RouteId.GetClientConnectionRun,
        tags: ["Connection Setups"],
        description:
          "The state of one of the signed-in user's connect runs, and the result the program reported for its app.",
        params: z.object({ id: ConnectRunIdSchema }),
        response: constructResponseSchema(ConnectRunSchema),
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return clientConnectionRunService.get({
        id: request.params.id,
        userId: request.user.id,
      });
    },
  );
};

export default routes;

// === Internal helpers

async function rateLimit(params: {
  /** The user for the page's calls, the address for the program's. */
  subject: string;
  action: string;
  maxRequests: number;
}) {
  if (
    await isRateLimited(
      `${CacheKey.ClientConnectionRateLimit}-${params.action}-${params.subject}`,
      { windowMs: 60_000, maxRequests: params.maxRequests },
    )
  ) {
    throw new ApiError(
      429,
      "Too many connection requests. Try again in one minute.",
    );
  }
}
