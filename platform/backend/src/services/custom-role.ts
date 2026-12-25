// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  OWNER_ROLE_NAME,
  type Permissions,
  PermissionsSchema,
} from "@archestra/shared";
import { z } from "zod";
import {
  assertLabelsWritable,
  assertNotManaged,
} from "@/auth/iac-managed-lock";
import { syncSystemRoleForRoleHolders } from "@/auth/system-role-sync";
import { getPermissionsForUserContext } from "@/auth/utils";
import { enterpriseTier } from "@/enterprise-tier";
import logger from "@/logging";
import { OrganizationRoleLabelModel } from "@/models/entity-labels";
import OrganizationRoleModel from "@/models/organization-role";
import {
  ApiError,
  LabelWithDetailsSchema,
  type OrganizationRole,
} from "@/types";

/**
 * Custom role writes, for the REST routes and the built-in tools alike: the
 * licence check, the rule that nobody grants a permission they lack, the
 * identifier check and the caches a write invalidates all live here, so the two surfaces
 * cannot drift.
 */

// === Schemas ===

const RoleNameSchema = z
  .string()
  .min(1, "Role name is required")
  .max(50, "Role name must be less than 50 characters");
const RoleDescriptionSchema = z
  .string()
  .max(200)
  .transform((value) => value.trim())
  .optional()
  .transform((value) => (value ? value : undefined));

const RoleLabelsSchema = z
  .array(LabelWithDetailsSchema)
  .optional()
  .describe("Key/value labels for the role. Given, they replace its labels.");

export const CreateRoleInputSchema = z.object({
  name: RoleNameSchema,
  description: RoleDescriptionSchema,
  permission: PermissionsSchema,
  labels: RoleLabelsSchema,
});

export const UpdateRoleInputSchema = z.object({
  name: RoleNameSchema.optional(),
  description: RoleDescriptionSchema,
  permission: PermissionsSchema.optional(),
  labels: RoleLabelsSchema,
});

/** Who is asking: permissions are resolved for this user in this organization. */
type RoleCaller = { userId: string; organizationId: string };

// === Operations ===

export async function createRole(params: {
  caller: RoleCaller;
  input: z.infer<typeof CreateRoleInputSchema>;
}) {
  assertCustomRolesLicensed();
  const { name, description, permission, labels } = params.input;
  const { organizationId } = params.caller;

  await assertCallerHoldsPermissions(params.caller, permission);
  await assertLabelsWritable({
    organizationId,
    kind: "role",
    currentIds: [],
    nextLabels: labels,
  });
  const roleIdentifier = generateRoleIdentifier(name);
  await assertRoleIdentifierIsFree(roleIdentifier, organizationId);

  logger.info(
    { name, roleIdentifier, permission, organizationId },
    "Creating role",
  );

  const created = await OrganizationRoleModel.create({
    organizationId,
    role: roleIdentifier,
    name,
    description,
    permission,
    // With the row, so it never exists without its IaC lock label.
    onCreated: async (roleId, tx) => {
      if (labels?.length)
        await OrganizationRoleLabelModel.syncLabels(roleId, labels, tx);
    },
  }).catch(rethrowDuplicateRoleName);

  OrganizationRoleModel.invalidatePermissionsCacheForRole(
    organizationId,
    created.role,
  );

  logger.info({ roleId: created.id }, "Role created successfully");
  return withLabels(normalizeRoleResponse(created));
}

export async function updateRole(params: {
  caller: RoleCaller;
  roleId: string;
  input: z.infer<typeof UpdateRoleInputSchema>;
}) {
  assertCustomRolesLicensed();
  const { roleId } = params;
  const { name, description, permission, labels } = params.input;
  const { organizationId } = params.caller;

  // Cannot update built-in (predefined or fixed) roles
  if (OrganizationRoleModel.isBuiltInRole(roleId)) {
    throw new ApiError(403, "Cannot update predefined roles");
  }

  const existingRole = await OrganizationRoleModel.getById(
    roleId,
    organizationId,
  );
  if (!existingRole) {
    throw new ApiError(404, "Role not found");
  }
  await assertNotManaged({ organizationId, kind: "role", ids: [roleId] });
  await assertLabelsWritable({
    organizationId,
    kind: "role",
    currentIds: [roleId],
    nextLabels: labels,
  });

  if (permission) {
    await assertCallerHoldsPermissions(params.caller, permission);
  }

  const updated = await OrganizationRoleModel.update({
    id: roleId,
    organizationId,
    name,
    description,
    permission,
  });
  if (!updated) {
    throw new ApiError(404, "Role not found");
  }
  if (labels !== undefined)
    await OrganizationRoleLabelModel.syncLabels(updated.id, labels);

  OrganizationRoleModel.invalidatePermissionsCacheForRole(
    organizationId,
    updated.role,
  );

  // The role's member:impersonate grant may have appeared or vanished;
  // resync the system-level user.role of everyone holding it (the
  // better-auth admin plugin gates impersonation on that column).
  if (permission) {
    await syncSystemRoleForRoleHolders(updated.role, organizationId);
  }

  return withLabels(normalizeRoleResponse(updated));
}

/** The role named by `roleId`, or 404. */
async function findRoleToDelete(params: {
  roleId: string;
  organizationId: string;
}): Promise<OrganizationRole> {
  const role = await OrganizationRoleModel.getById(
    params.roleId,
    params.organizationId,
  );
  if (!role) {
    throw new ApiError(404, "Role not found");
  }
  return role;
}

/**
 * Refuses a role that cannot be deleted: one managed as code, or one somebody
 * still holds.
 */
export async function assertRoleCanBeDeleted(
  role: OrganizationRole,
  organizationId: string,
): Promise<void> {
  await assertNotManaged({ organizationId, kind: "role", ids: [role.id] });
  const check = await OrganizationRoleModel.canDelete(role.id, organizationId);
  if (!check.canDelete) {
    throw new ApiError(400, check.reason || "Cannot delete role");
  }
}

/** Deletes a role already checked with {@link assertRoleCanBeDeleted}. */
export async function applyRoleDelete(
  role: OrganizationRole,
  organizationId: string,
): Promise<void> {
  await OrganizationRoleModel.delete(role.id, organizationId);
  OrganizationRoleModel.invalidatePermissionsCacheForRole(
    organizationId,
    role.role,
  );
}

export async function deleteRole(params: {
  organizationId: string;
  roleId: string;
}): Promise<void> {
  const role = await findRoleToDelete(params);
  await assertRoleCanBeDeleted(role, params.organizationId);
  await applyRoleDelete(role, params.organizationId);
}

// === Internal helpers ===

/**
 * Nobody hands out a permission they do not hold: a role's permissions must be
 * a subset of the caller's own, on create and on every change to them.
 */
async function assertCallerHoldsPermissions(
  caller: RoleCaller,
  permission: Permissions,
): Promise<void> {
  const validation = OrganizationRoleModel.validateRolePermissions(
    await getPermissionsForUserContext(caller),
    permission,
  );
  if (!validation.valid) {
    throw new ApiError(
      403,
      `You cannot grant permissions you don't have: ${validation.missingPermissions.join(", ")}`,
    );
  }
}

/**
 * Custom roles are an enterprise feature, with the small-team allowance
 * applied (see `enterpriseTier`). Only the operations that ADD to an
 * organization's RBAC configuration are refused without a licence: creating a
 * role, and editing an existing one — an ungated edit would be a create in
 * disguise, since renaming a role and rewriting its permissions produces a new
 * role in all but id.
 *
 * Deleting stays open on purpose. It is the unwind direction, it grants
 * nothing, and a deployment that grows past the free-tier threshold must still
 * be able to remove the custom roles it made while under it. (Same shape as
 * two-factor enrolment in `better-auth.ts`, where enabling is gated but
 * disabling is not.) Reads stay open too: permission resolution depends on
 * them, and the roles page renders its list dimmed rather than empty.
 */
function assertCustomRolesLicensed(): void {
  if (!enterpriseTier.isCoreActive()) {
    throw new ApiError(
      403,
      "Custom roles are an enterprise feature. Please contact " +
        "sales@archestra.ai to enable it.",
    );
  }
}

/**
 * Generates an immutable role identifier from a human-readable name
 */
const generateRoleIdentifier = (title: string): string => {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, ""); // Remove leading/trailing underscores
};

/**
 * A custom role's identifier must not collide with a predefined role name or
 * with another custom role in the same organization. The unique index on
 * (organization_id, role) is the real guard — this check exists to return a
 * useful message instead of a constraint violation in the common case.
 */
async function assertRoleIdentifierIsFree(
  roleIdentifier: string,
  organizationId: string,
): Promise<void> {
  if (!roleIdentifier) {
    throw new ApiError(
      400,
      "Role name must contain at least one letter or number",
    );
  }

  if (OrganizationRoleModel.isBuiltInRole(roleIdentifier)) {
    throw new ApiError(
      400,
      `"${roleIdentifier}" is a predefined role name and cannot be used for a custom role`,
    );
  }

  // better-auth's legacy creator role means Admin for the members who still
  // hold it; a custom role taking the name would redefine what they may do.
  if (roleIdentifier === OWNER_ROLE_NAME) {
    throw new ApiError(
      400,
      `"${roleIdentifier}" is a reserved role name and cannot be used for a custom role`,
    );
  }

  const existing = await OrganizationRoleModel.getByIdentifier(
    roleIdentifier,
    organizationId,
  );
  if (existing) {
    throw new ApiError(400, "That role name is already taken");
  }
}

/** Two creates racing on the same name land here rather than as a 500. */
function rethrowDuplicateRoleName(error: unknown): never {
  const err = error as { code?: string; cause?: { code?: string } };
  if (
    err.code === POSTGRES_UNIQUE_VIOLATION ||
    err.cause?.code === POSTGRES_UNIQUE_VIOLATION
  ) {
    throw new ApiError(400, "That role name is already taken");
  }
  throw error;
}

const POSTGRES_UNIQUE_VIOLATION = "23505";

function normalizeRoleResponse(roleData: {
  id: string;
  organizationId: string;
  role: string;
  name: string;
  description?: string | null;
  permission: unknown;
  createdAt: Date | string;
  updatedAt?: Date | string | null;
}) {
  return {
    id: roleData.id,
    organizationId: roleData.organizationId,
    role: roleData.role,
    name: roleData.name,
    description: roleData.description ?? null,
    permission: parsePermissions(roleData.permission),
    createdAt: toDate(roleData.createdAt),
    updatedAt: roleData.updatedAt ? toDate(roleData.updatedAt) : null,
    predefined: false,
  };
}

async function withLabels<T extends { id: string }>(role: T) {
  return {
    ...role,
    labels: await OrganizationRoleLabelModel.getLabelsFor(role.id),
  };
}

function parsePermissions(value: unknown) {
  return OrganizationRoleModel.sanitizePermissions(value);
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}
