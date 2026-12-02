// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  deriveResourceIdentifier,
  findResourceNameConflict,
  isSameResourceName,
  type Permissions,
  PermissionsSchema,
  RESOURCE_NAME_RULES,
  resourceNameSchema,
} from "@archestra/shared";
import { fixedRoles } from "@archestra/shared/fixed-roles";
import { z } from "zod";
import { syncSystemRoleForRoleHolders } from "@/auth/system-role-sync";
import { getPermissionsForUserContext } from "@/auth/utils";
import { enterpriseTier } from "@/enterprise-tier";
import logger from "@/logging";
import type { NameClaim } from "@/models/_shared/name-claim";
import OrganizationRoleModel from "@/models/organization-role";
import { ApiError, type OrganizationRole } from "@/types";
import {
  isResourceNameClaimViolation,
  saveWithNameCheck,
} from "@/utils/name-conflict";

/**
 * Custom role writes, for the REST routes and the built-in tools alike: the
 * licence check, the rule that nobody grants a permission they lack, the name
 * rules and the caches a write invalidates all live here, so the two surfaces
 * cannot drift.
 */

// === Schemas ===

const RoleNameSchema = resourceNameSchema(RESOURCE_NAME_RULES.role);
const RoleDescriptionSchema = z
  .string()
  .max(200)
  .transform((value) => value.trim() || null)
  .optional();

export const CreateRoleInputSchema = z.object({
  name: RoleNameSchema,
  description: RoleDescriptionSchema,
  permission: PermissionsSchema,
});

export const UpdateRoleInputSchema = z.object({
  name: RoleNameSchema.optional(),
  description: RoleDescriptionSchema,
  permission: PermissionsSchema.optional(),
});

/** Who is asking: permissions are resolved for this user in this organization. */
type RoleCaller = { userId: string; organizationId: string };

// === Operations ===

export async function createRole(params: {
  caller: RoleCaller;
  input: z.infer<typeof CreateRoleInputSchema>;
}) {
  assertCustomRolesLicensed();
  const { name, description, permission } = params.input;
  const { organizationId } = params.caller;

  await assertCallerHoldsPermissions(params.caller, permission);
  assertRoleGrantsSomething(permission);
  const checkName = () => assertRoleNameIsFree({ name, organizationId });
  const nameClaim = await checkName();
  const roleIdentifier = await generateRoleIdentifier(name, organizationId);

  logger.info(
    { name, roleIdentifier, permission, organizationId },
    "Creating role",
  );

  const created = await saveWithNameCheck({
    checked: nameClaim,
    recheck: checkName,
    write: (nameClaim) =>
      OrganizationRoleModel.create({
        organizationId,
        role: roleIdentifier,
        name,
        description,
        permission,
        nameClaim,
      }),
    isNameViolation: isRoleNameViolation,
    taken: roleNameTaken,
  }).catch(rethrowDuplicateRoleName);

  OrganizationRoleModel.invalidatePermissionsCacheForRole(
    organizationId,
    created.role,
  );

  logger.info({ roleId: created.id }, "Role created successfully");
  return normalizeRoleResponse(created);
}

export async function updateRole(params: {
  caller: RoleCaller;
  roleId: string;
  input: z.infer<typeof UpdateRoleInputSchema>;
}) {
  assertCustomRolesLicensed();
  const { roleId } = params;
  const { name, description, permission } = params.input;
  const { organizationId } = params.caller;

  assertRoleIsNotBuiltIn(roleId, "update");

  const existingRole = await OrganizationRoleModel.getById(
    roleId,
    organizationId,
  );
  if (!existingRole) {
    throw new ApiError(404, "Role not found");
  }

  // A role saved before the name rule keeps its name until it is renamed.
  const checkName = async (): Promise<NameClaim | undefined> => {
    if (name === undefined) return undefined;
    return assertRoleNameIsFree({
      name,
      organizationId,
      exceptRoleId: existingRole.id,
    });
  };
  const nameClaim = await checkName();

  if (permission) {
    // A role that already grants nothing may be saved as it is; a role
    // cannot be emptied.
    if (roleGrantsSomething(existingRole.permission)) {
      assertRoleGrantsSomething(permission);
    }
    await assertCallerHoldsPermissions(params.caller, permission);
  }

  const updated = await saveWithNameCheck({
    checked: nameClaim,
    recheck: checkName,
    write: (nameClaim) =>
      OrganizationRoleModel.update({
        id: roleId,
        organizationId,
        name,
        description,
        permission,
        nameClaim,
      }),
    isNameViolation: isRoleNameViolation,
    taken: roleNameTaken,
  });
  if (!updated) {
    throw new ApiError(404, "Role not found");
  }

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

  return normalizeRoleResponse(updated);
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

/** Refuses a built-in role, and a role somebody still holds. */
export async function assertRoleCanBeDeleted(
  role: OrganizationRole,
  organizationId: string,
): Promise<void> {
  assertRoleIsNotBuiltIn(role.role, "delete");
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
 * The same refusal for every write to a role defined in code, with the same
 * status: the caller may not do this, whatever they send.
 */
function assertRoleIsNotBuiltIn(
  roleIdentifier: string,
  action: "update" | "delete",
): void {
  if (OrganizationRoleModel.isBuiltInRole(roleIdentifier)) {
    throw new ApiError(403, `Cannot ${action} predefined roles`);
  }
}

/**
 * A role's name is what admins pick it by, so the name itself must be unique:
 * among the organization's custom roles and against the built-in role names.
 * The identifier is no part of this check (see generateRoleIdentifier).
 */
async function assertRoleNameIsFree(params: {
  name: string;
  organizationId: string;
  exceptRoleId?: string;
}): Promise<NameClaim> {
  const { name, organizationId, exceptRoleId } = params;

  const customRoles = (
    await OrganizationRoleModel.getAll(organizationId)
  ).filter((role) => !role.predefined);
  const current = customRoles.find((role) => role.id === exceptRoleId);
  if (current && isSameResourceName(current.name, name))
    return { keep: current.name };
  const builtIn = findResourceNameConflict(
    [...OrganizationRoleModel.getPredefinedOnly(organizationId), ...fixedRoles],
    name,
  );
  if (builtIn) {
    throw new ApiError(
      400,
      `"${builtIn.name}" is a predefined role name and cannot be used for a custom role`,
    );
  }

  if (
    findResourceNameConflict(
      customRoles,
      name,
      (role) => role.id === exceptRoleId,
    )
  ) {
    throw roleNameTaken();
  }
  return "take";
}

const ROLE_NAME_TAKEN_MESSAGE = "That role name is already taken";

/** The answer of the name check, also given when a save loses a race for a name. */
function roleNameTaken(): ApiError {
  return new ApiError(400, ROLE_NAME_TAKEN_MESSAGE);
}

/** A save that lost a race for a role name at the database. */
const isRoleNameViolation = isResourceNameClaimViolation;

/**
 * The immutable identifier members' role assignments store. It stays ASCII
 * (`[a-z0-9_]`): role lists are comma-joined strings, and team roles and
 * identity-provider mappings name roles by it. Derived from the name, with a
 * numeric suffix when another role already has the derived identifier, and
 * `role` for a name without Latin letters or digits. Existing roles keep the
 * identifier they have.
 */
async function generateRoleIdentifier(
  name: string,
  organizationId: string,
): Promise<string> {
  return deriveResourceIdentifier({
    name,
    separator: "_",
    fallback: "role",
    isTaken: async (identifier) =>
      OrganizationRoleModel.isBuiltInRole(identifier) ||
      (await OrganizationRoleModel.getByIdentifier(
        identifier,
        organizationId,
      )) !== null,
  });
}

/** The wizard does not create a role that grants nothing; neither does the API. */
function assertRoleGrantsSomething(permission: Permissions): void {
  if (!roleGrantsSomething(permission)) {
    throw new ApiError(400, "Select at least one permission for the role");
  }
}

function roleGrantsSomething(permission: Permissions): boolean {
  return Object.values(
    OrganizationRoleModel.sanitizePermissions(permission),
  ).some((actions) => actions.length > 0);
}

/**
 * Two creates whose names give one identifier, saved at the same moment, land
 * here rather than as a 500. A lost race for the name itself is answered by
 * the name check, through `saveWithNameCheck`.
 */
function rethrowDuplicateRoleName(error: unknown): never {
  const err = error as { code?: string; cause?: { code?: string } };
  if (
    err.code === POSTGRES_UNIQUE_VIOLATION ||
    err.cause?.code === POSTGRES_UNIQUE_VIOLATION
  ) {
    throw new ApiError(400, ROLE_NAME_TAKEN_MESSAGE);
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

function parsePermissions(value: unknown) {
  return OrganizationRoleModel.sanitizePermissions(value);
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}
