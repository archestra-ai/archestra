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
import { constructResponseSchema, SelectOrganizationRoleSchema } from "@/types";

const WithUsageQuerySchema = z.object({
  // A query string "true" or "false" read as a boolean, as the teams list
  // reads its switches; the generated client then takes a boolean.
  withUsage: z
    .preprocess(
      (value) => (value === "false" ? false : value === "true" ? true : value),
      z.boolean(),
    )
    .optional()
    .default(false)
    .describe(
      "Include `usage`: how many users, pending invitations, teams and service accounts hold each role. Off by default: it costs four extra counts.",
    ),
});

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
        }).extend(WithUsageQuerySchema.shape),
        response: constructResponseSchema(
          createPaginatedResponseSchema(SelectOrganizationRoleSchema),
        ),
      },
    },
    async ({ organizationId, user, query }, reply) => {
      const { limit, offset, name, kind, withUsage } = query;
      const result = await listRoles({
        caller: { userId: user.id, organizationId },
        limit,
        offset,
        name,
        customOnly: kind === "custom",
        withUsage,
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
        querystring: WithUsageQuerySchema,
        response: constructResponseSchema(SelectOrganizationRoleSchema),
      },
    },
    async ({ params: { roleId }, query, organizationId }, reply) => {
      return reply.send(
        await getRole({ roleId, organizationId, withUsage: query.withUsage }),
      );
    },
  );
};

export default organizationRoleRoutes;
