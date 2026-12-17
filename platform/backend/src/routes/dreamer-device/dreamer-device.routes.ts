import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { dreamerService } from "@/services/dreamer";
import { sessionUploadService } from "@/services/session-upload";
import { constructResponseSchema } from "@/types";
import {
  DreamerApplySchema,
  DreamerDeviceProposalSchema,
  PutDreamerDeviceApplyBodySchema,
} from "@/types/dreamer";

/**
 * The `archestra` program reads the person's personal Dreamer proposals here
 * and writes them to their own files (`archestra dreamer list` and
 * `apply`), then says how each apply went. It signs each call with its
 * device key (`Authorization: Bearer`), as the session uploads do, so these
 * routes are public in the auth middleware and check the key themselves.
 * They serve no page and get no built-in tool: their caller is a program.
 */
const dreamerDeviceRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    "/api/dreamer-device/proposals",
    {
      schema: {
        operationId: RouteId.GetDreamerDeviceProposals,
        hide: true,
        description:
          "The caller's personal Dreamer proposals that the archestra program applies to their own files and that are not applied yet",
        tags: ["Dreamer"],
        response: constructResponseSchema(z.array(DreamerDeviceProposalSchema)),
      },
    },
    async (request, reply) => {
      const caller = await sessionUploadService.caller(
        request.headers.authorization,
      );
      return reply
        .header("cache-control", "no-store")
        .send(
          await dreamerService.listDeviceProposals({ caller: caller.owner }),
        );
    },
  );

  fastify.put(
    "/api/dreamer-device/proposals/:id/apply",
    {
      schema: {
        operationId: RouteId.PutDreamerDeviceApply,
        hide: true,
        description:
          "Keep how the archestra program's apply of one of the caller's personal proposals went: done, or failed and why. A proposal already applied stays so.",
        tags: ["Dreamer"],
        params: z.object({ id: z.string().uuid() }),
        body: PutDreamerDeviceApplyBodySchema,
        response: constructResponseSchema(DreamerApplySchema),
      },
    },
    async (request, reply) => {
      const caller = await sessionUploadService.caller(
        request.headers.authorization,
      );
      return reply.send(
        await dreamerService.saveDeviceApply({
          caller: caller.owner,
          id: request.params.id,
          result: request.body,
        }),
      );
    },
  );
};

export default dreamerDeviceRoutes;
