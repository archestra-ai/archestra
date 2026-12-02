import {
  calculatePaginationMeta,
  createPaginatedResponseSchema,
  PaginationQuerySchema,
  PredefinedRoleNameSchema,
  RouteId,
} from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hasPermission } from "@/auth";
import { OrganizationRoleModel } from "@/models";
import {
  ApiError,
  constructResponseSchema,
  type OrganizationRole,
  SelectOrganizationRoleSchema,
} from "@/types";

const CustomRoleIdSchema = z
  .string()
  .min(1)
  .describe("Custom role ID (base62)");
const PredefinedRoleNameOrCustomRoleIdSchema = z
  .union([PredefinedRoleNameSchema, CustomRoleIdSchema])
  .describe("Predefined role name or custom role ID");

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
    async ({ organizationId, headers, query }, reply) => {
      const { success: canManageRoles } = await hasPermission(
        { ac: ["create"] },
        headers,
      );
      const { limit, offset, name, kind, withUsage } = query;

      const result = await OrganizationRoleModel.getAllPaginated({
        organizationId,
        limit,
        offset,
        name,
        customOnly: kind === "custom",
        isAdmin: canManageRoles,
      });

      return reply.send({
        data: withUsage
          ? await attachUsage(result.data, organizationId)
          : result.data,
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
      const result = await OrganizationRoleModel.getById(
        roleId,
        organizationId,
      );

      if (!result) {
        throw new ApiError(404, "Role not found");
      }

      return reply.send(
        query.withUsage
          ? (await attachUsage([result], organizationId))[0]
          : result,
      );
    },
  );
};

export default organizationRoleRoutes;

// ===================================================================
// Internal helpers
// ===================================================================

/** The roles with who holds each, counted in one pass for the whole list. */
async function attachUsage(
  roles: OrganizationRole[],
  organizationId: string,
): Promise<OrganizationRole[]> {
  const usage = await OrganizationRoleModel.getUsage({
    organizationId,
    roles: roles.map((role) => role.role),
  });
  return roles.map((role) => ({ ...role, usage: usage.get(role.role) }));
}
