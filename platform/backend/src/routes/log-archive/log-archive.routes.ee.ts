// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { logArchiveService } from "@/services/log-archive.ee";
import { constructResponseSchema } from "@/types";
import {
  LogArchiveStatusSchema,
  UpdateLogArchiveSettingsRequestSchema,
} from "@/types/log-archive.ee";

/**
 * The organization's log archive: which blob provider the content of old
 * LLM and MCP logs moves to, and how the last run went.
 */
const logArchiveRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    "/api/organization/log-archive",
    {
      schema: {
        operationId: RouteId.GetLogArchive,
        description:
          "Get the log archive: the blob provider old log content moves to, the deployment's archive age, and the last run.",
        tags: ["Log Archive"],
        response: constructResponseSchema(LogArchiveStatusSchema),
      },
    },
    async ({ organizationId }, reply) => {
      return reply.send(await logArchiveService.getStatus(organizationId));
    },
  );

  fastify.patch(
    "/api/organization/log-archive",
    {
      schema: {
        operationId: RouteId.UpdateLogArchive,
        description:
          "Pick the blob provider the content of old LLM and MCP logs moves to, or null to stop archiving. Enterprise feature.",
        tags: ["Log Archive"],
        body: UpdateLogArchiveSettingsRequestSchema,
        response: constructResponseSchema(LogArchiveStatusSchema),
      },
    },
    async ({ organizationId, body }, reply) => {
      return reply.send(
        await logArchiveService.update({
          organizationId,
          blobProviderId: body.blobProviderId,
        }),
      );
    },
  );
};

export default logArchiveRoutes;
