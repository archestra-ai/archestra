import { PredefinedRoleNameSchema } from "@archestra/shared";
import { z } from "zod";
import { userHasPermission } from "@/auth/utils";
import OrganizationRoleModel from "@/models/organization-role";
import { ApiError, type OrganizationRole } from "@/types";

/**
 * Role reads, for the REST routes and the built-in tools alike. Writes are in
 * `custom-role.ts`.
 */

export const CustomRoleIdSchema = z
  .string()
  .min(1)
  .describe("Custom role ID (base62)");
export const PredefinedRoleNameOrCustomRoleIdSchema = z
  .union([PredefinedRoleNameSchema, CustomRoleIdSchema])
  .describe("Predefined role name or custom role ID");

/**
 * A page of the organization's roles. A caller who cannot create roles sees
 * the built-in ones only: the custom roles are an administrator's view.
 */
export async function listRoles(params: {
  caller: { userId: string; organizationId: string };
  limit: number;
  offset: number;
  name?: string;
  customOnly?: boolean;
  withUsage?: boolean;
}): Promise<{ data: OrganizationRole[]; total: number }> {
  const { organizationId, userId } = params.caller;
  const result = await OrganizationRoleModel.getAllPaginated({
    organizationId,
    limit: params.limit,
    offset: params.offset,
    name: params.name,
    customOnly: params.customOnly,
    isAdmin: await userHasPermission(userId, organizationId, "ac", "create"),
  });
  return {
    data: params.withUsage
      ? await attachUsage(result.data, organizationId)
      : result.data,
    total: result.total,
  };
}

/** One role by built-in name or custom role ID, or 404. */
export async function getRole(params: {
  organizationId: string;
  roleId: string;
  withUsage?: boolean;
}): Promise<OrganizationRole> {
  const role = await OrganizationRoleModel.getById(
    params.roleId,
    params.organizationId,
  );
  if (!role) {
    throw new ApiError(404, "Role not found");
  }
  return params.withUsage
    ? (await attachUsage([role], params.organizationId))[0]
    : role;
}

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
