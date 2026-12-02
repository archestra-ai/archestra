import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { OrganizationRoleModel } from "@/models";
import {
  applyRoleDelete,
  assertRoleCanBeDeleted,
  CreateRoleInputSchema,
  createRole,
  deleteRole,
  UpdateRoleInputSchema,
  updateRole,
} from "@/services/custom-role";
import {
  CustomRoleIdSchema,
  PredefinedRoleNameOrCustomRoleIdSchema,
} from "@/services/organization-role";
import {
  constructResponseSchema,
  DeleteObjectResponseSchema,
  SelectOrganizationRoleSchema,
} from "@/types";
import { BulkDeleteBodySchema, BulkOutcomeSchema, runBulk } from "./bulk-route";

/**
 * Custom role CRUD routes (Enterprise Edition only)
 * GET routes are in organization-role.ts (open-source)
 */
const customRoleRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.post(
    "/api/roles",
    {
      schema: {
        operationId: RouteId.CreateRole,
        description: "Create a new custom role",
        tags: ["Roles"],
        body: CreateRoleInputSchema,
        response: constructResponseSchema(SelectOrganizationRoleSchema),
      },
    },
    async ({ body, user, organizationId }, reply) => {
      return reply.send(
        await createRole({
          caller: { userId: user.id, organizationId },
          input: body,
        }),
      );
    },
  );

  fastify.put(
    "/api/roles/:roleId",
    {
      schema: {
        operationId: RouteId.UpdateRole,
        description: "Update a custom role",
        tags: ["Roles"],
        params: z.object({
          roleId: PredefinedRoleNameOrCustomRoleIdSchema,
        }),
        body: UpdateRoleInputSchema,
        response: constructResponseSchema(SelectOrganizationRoleSchema),
      },
    },
    async ({ params: { roleId }, body, user, organizationId }, reply) => {
      return reply.send(
        await updateRole({
          caller: { userId: user.id, organizationId },
          roleId,
          input: body,
        }),
      );
    },
  );

  fastify.delete(
    "/api/roles/bulk",
    {
      schema: {
        operationId: RouteId.BulkDeleteRoles,
        description:
          "Delete several custom roles in one request. A role that cannot be " +
          "deleted — a predefined one, or one still held by a member — is " +
          "reported in `failed` with that reason, and the rest of the batch " +
          "still applies.",
        tags: ["Roles"],
        body: BulkDeleteBodySchema,
        response: constructResponseSchema(BulkOutcomeSchema),
      },
    },
    async (request, reply) => {
      const { organizationId } = request;
      const snapshot = async (ids: string[]) => {
        const roles = await Promise.all(
          ids.map((id) => OrganizationRoleModel.getById(id, organizationId)),
        );
        return {
          roles: roles
            .filter((role) => role !== null)
            .map((role) => ({ id: role.id, role: role.role }))
            .sort((a, b) => a.id.localeCompare(b.id)),
        };
      };

      const outcome = await runBulk({
        ids: request.body.ids,
        logLabel: "roles bulk delete",
        notFoundMessage: "Role not found",
        unexpectedMessage: "Could not delete this role",
        load: async (ids) => {
          const roles = await Promise.all(
            ids.map((id) => OrganizationRoleModel.getById(id, organizationId)),
          );
          return new Map(
            roles
              .filter((role) => role !== null)
              .map((role) => [role.id, role] as const),
          );
        },
        // The name its author typed: the outcome is read by a person.
        describe: (role) => role.name,
        authorize: (role) => assertRoleCanBeDeleted(role, organizationId),
        applyEach: (role) => applyRoleDelete(role, organizationId),
        audit: { target: request, snapshot },
      });

      return reply.send(outcome);
    },
  );

  fastify.delete(
    "/api/roles/:roleId",
    {
      schema: {
        operationId: RouteId.DeleteRole,
        description: "Delete a custom role",
        tags: ["Roles"],
        params: z.object({
          roleId: CustomRoleIdSchema,
        }),
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async ({ params: { roleId }, organizationId }, reply) => {
      await deleteRole({ roleId, organizationId });
      return reply.send({ success: true });
    },
  );
};

export default customRoleRoutes;
