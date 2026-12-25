import {
  calculatePaginationMeta,
  createPaginatedResponseSchema,
  PaginationQuerySchema,
  RouteId,
} from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  getRole,
  listRoles,
  PredefinedRoleNameOrCustomRoleIdSchema,
} from "@/services/organization-role";
import {
  constructResponseSchema,
  OrganizationRoleWithLabelsSchema,
} from "@/types";

const organizationRoleRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    "/api/roles",
    {
      schema: {
        operationId: RouteId.GetRoles,
        description: "Get all roles in the organization",
        tags: ["Roles"],
        querystring: PaginationQuerySchema.extend({
          name: z.string().optional(),
          kind: z
            .enum(["custom"])
            .optional()
            .describe(
              "Limit the list to one kind of role. `custom` leaves out the built-in roles, which cannot be edited.",
            ),
        }),
        response: constructResponseSchema(
          createPaginatedResponseSchema(OrganizationRoleWithLabelsSchema),
        ),
      },
    },
    async ({ organizationId, user, query }, reply) => {
      const { limit, offset, name, kind } = query;
      const result = await listRoles({
        caller: { userId: user.id, organizationId },
        limit,
        offset,
        name,
        customOnly: kind === "custom",
      });

      return reply.send({
        data: result.data,
        pagination: calculatePaginationMeta(result.total, { limit, offset }),
      });
    },
  );

  fastify.get(
    "/api/roles/:roleId",
    {
      schema: {
        operationId: RouteId.GetRole,
        description: "Get a specific role by ID",
        tags: ["Roles"],
        params: z.object({
          roleId: PredefinedRoleNameOrCustomRoleIdSchema,
        }),
        response: constructResponseSchema(OrganizationRoleWithLabelsSchema),
      },
    },
    async ({ params: { roleId }, organizationId }, reply) => {
      return reply.send(await getRole({ roleId, organizationId }));
    },
  );
};

export default organizationRoleRoutes;
