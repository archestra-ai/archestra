import { PredefinedRoleNameSchema } from "@archestra/shared";
import { z } from "zod";
import { OrganizationRoleLabelModel } from "@/models/entity-labels";
import OrganizationRoleModel from "@/models/organization-role";
import { ApiError, type OrganizationRoleWithLabels } from "@/types";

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
 * A page of the organization's roles, built-in and custom. Both callers, the
 * route and the list_roles tool, require `ac: read`, which is what viewing
 * custom roles takes; reading one by ID needs no more.
 */
export async function listRoles(params: {
  caller: { userId: string; organizationId: string };
  limit: number;
  offset: number;
  name?: string;
  customOnly?: boolean;
}): Promise<{ data: OrganizationRoleWithLabels[]; total: number }> {
  const result = await OrganizationRoleModel.getAllPaginated({
    organizationId: params.caller.organizationId,
    limit: params.limit,
    offset: params.offset,
    name: params.name,
    customOnly: params.customOnly,
  });
  const labels = await OrganizationRoleLabelModel.getLabelsForMany(
    result.data.filter((role) => !role.predefined).map((role) => role.id),
  );
  return {
    data: result.data.map((role) => ({
      ...role,
      labels: labels.get(role.id) ?? [],
    })),
    total: result.total,
  };
}

/** One role by built-in name or custom role ID, or 404. */
export async function getRole(params: {
  organizationId: string;
  roleId: string;
}): Promise<OrganizationRoleWithLabels> {
  const role = await OrganizationRoleModel.getById(
    params.roleId,
    params.organizationId,
  );
  if (!role) {
    throw new ApiError(404, "Role not found");
  }
  return {
    ...role,
    labels: role.predefined
      ? []
      : await OrganizationRoleLabelModel.getLabelsFor(role.id),
  };
}
