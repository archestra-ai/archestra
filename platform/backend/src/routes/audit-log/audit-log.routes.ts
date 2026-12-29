import {
  CursorQuerySchema,
  createCursorPaginatedResponseSchema,
  RouteId,
} from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { AuditLogModel } from "@/models";
import {
  AuditLogFiltersSchema,
  canSeeEveryActor,
  getAuditLog,
  listAuditLogs,
} from "@/services/audit-log";
import {
  AuditLogWithImpersonatorSchema,
  constructResponseSchema,
} from "@/types";

const auditLogRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    "/api/audit-logs",
    {
      schema: {
        operationId: RouteId.GetAuditLogs,
        description:
          "Get paginated audit log events for the organization. Requires auditLog:read permission (Admin only by default).",
        tags: ["Audit Log"],
        querystring: AuditLogFiltersSchema.merge(CursorQuerySchema),
        response: constructResponseSchema(
          createCursorPaginatedResponseSchema(AuditLogWithImpersonatorSchema),
        ),
      },
    },
    async ({ query, user, organizationId }, reply) => {
      return reply.send(
        await listAuditLogs({
          caller: { userId: user.id, organizationId },
          ...query,
        }),
      );
    },
  );

  fastify.get(
    "/api/audit-logs/resources",
    {
      schema: {
        operationId: RouteId.GetAuditLogResources,
        description:
          "Get the resources that have audit events, for the log's resource filter. Covers agents, apps, environments, MCP servers, roles, skills, teams and webhook triggers. Each resource has the name from its latest named event. Requires auditLog:read. Without auditLog:admin, only resources from the caller's own events are listed.",
        tags: ["Audit Log"],
        querystring: z.object({
          search: z
            .string()
            .trim()
            .max(200)
            .optional()
            .describe("Case-insensitive substring of the resource name"),
          resourceId: z
            .string()
            .optional()
            .describe(
              "Return only this resource, e.g. to label a preselected filter",
            ),
          resourceType: z
            .string()
            .optional()
            .describe(
              "Offer only resources of these types (comma-separated), e.g. the type picked in the event filter",
            ),
          limit: z.coerce
            .number()
            .int()
            .min(1)
            .max(100)
            .default(50)
            .describe("Maximum number of resources to return"),
        }),
        response: constructResponseSchema(
          z.object({
            data: z.array(
              z.object({
                resourceType: z.string(),
                resourceId: z.string(),
                name: z.string(),
                detail: z
                  .string()
                  .nullable()
                  .describe(
                    "A second line to tell resources apart: the owner (agents, apps, MCP servers, skills) and the description, joined by ' · '. Null when neither is set or the resource's row is gone",
                  ),
              }),
            ),
          }),
        ),
      },
    },
    async (
      {
        query: { search, resourceId, resourceType, limit },
        user,
        organizationId,
      },
      reply,
    ) => {
      const caller = { userId: user.id, organizationId };
      const data = await AuditLogModel.findResourceOptions({
        organizationId,
        resourceTypes: scopeResourceTypes(resourceType),
        actorId: (await canSeeEveryActor(caller)) ? undefined : user.id,
        search: search || undefined,
        resourceId,
        limit,
      });
      return reply.send({ data });
    },
  );

  fastify.get(
    "/api/audit-logs/:id",
    {
      schema: {
        operationId: RouteId.GetAuditLog,
        description:
          "Get a single audit log event by ID. Requires auditLog:read permission (Admin only by default).",
        tags: ["Audit Log"],
        params: z.object({
          id: z.string().uuid(),
        }),
        response: constructResponseSchema(AuditLogWithImpersonatorSchema),
      },
    },
    async ({ params: { id }, user, organizationId }, reply) => {
      return reply.send(
        await getAuditLog({ caller: { userId: user.id, organizationId }, id }),
      );
    },
  );
};

export default auditLogRoutes;

// === Internal helpers

/** Resource types that the log's resource filter lists by name. */
const RESOURCE_FILTER_TYPES = [
  "agent",
  "app",
  "environment",
  "mcpServer",
  "role",
  "skill",
  "team",
  "webhookTrigger",
] as const;

/** The offered types, narrowed to a requested comma-separated subset. */
function scopeResourceTypes(requested: string | undefined): readonly string[] {
  if (!requested) return RESOURCE_FILTER_TYPES;
  const wanted = new Set(requested.split(",").map((type) => type.trim()));
  return RESOURCE_FILTER_TYPES.filter((type) => wanted.has(type));
}
