import {
  deriveResourceIdentifier,
  findResourceNameConflict,
  isSameResourceName,
  type Permissions,
  PermissionsSchema,
  PredefinedRoleNameSchema,
  RESOURCE_NAME_RULES,
  RouteId,
  resourceNameSchema,
} from "@archestra/shared";
import { fixedRoles } from "@archestra/shared/fixed-roles";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { syncSystemRoleForRoleHolders } from "@/auth/system-role-sync";
import { getPermissionsForUserContext } from "@/auth/utils";
import { enterpriseTier } from "@/enterprise-tier";
import logger from "@/logging";
import { OrganizationRoleModel } from "@/models";
import type { NameClaim } from "@/models/_shared/name-claim";
import {
  ApiError,
  constructResponseSchema,
  DeleteObjectResponseSchema,
  SelectOrganizationRoleSchema,
} from "@/types";
import {
  isResourceNameClaimViolation,
  saveWithNameCheck,
} from "@/utils/name-conflict";
import { BulkDeleteBodySchema, BulkOutcomeSchema, runBulk } from "./bulk-route";

const CreateUpdateRoleNameSchema = resourceNameSchema(RESOURCE_NAME_RULES.role);
const RoleDescriptionSchema = z
  .string()
  .max(200)
  .transform((value) => value.trim() || null)
  .optional();

const CustomRoleIdSchema = z
  .string()
  .min(1)
  .describe("Custom role ID (base62)");
const PredefinedRoleNameOrCustomRoleIdSchema = z
  .union([PredefinedRoleNameSchema, CustomRoleIdSchema])
  .describe("Predefined role name or custom role ID");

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
        body: z.object({
          name: CreateUpdateRoleNameSchema,
          description: RoleDescriptionSchema,
          permission: PermissionsSchema,
        }),
        response: constructResponseSchema(SelectOrganizationRoleSchema),
      },
    },
    async (request, reply) => {
      assertCustomRolesLicensed();

      const { name, description, permission } = request.body;
      const { organizationId, user } = request;

      // Get user's permissions to validate they can grant these permissions
      const userPermissions = await getPermissionsForUserContext({
        userId: user.id,
        organizationId,
      });

      const validation = OrganizationRoleModel.validateRolePermissions(
        userPermissions,
        permission,
      );

      if (!validation.valid) {
        throw new ApiError(
          403,
          `You cannot grant permissions you don't have: ${validation.missingPermissions.join(", ")}`,
        );
      }

      assertRoleGrantsSomething(permission);
      const checkName = () => assertRoleNameIsFree({ name, organizationId });
      const nameClaim = await checkName();
      const roleIdentifier = await generateRoleIdentifier(name, organizationId);

      logger.info(
        {
          name,
          roleIdentifier,
          permission,
          organizationId,
        },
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
      return reply.send(normalizeRoleResponse(created));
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
        body: z.object({
          name: CreateUpdateRoleNameSchema.optional(),
          description: RoleDescriptionSchema,
          permission: PermissionsSchema.optional(),
        }),
        response: constructResponseSchema(SelectOrganizationRoleSchema),
      },
    },
    async (
      {
        params: { roleId },
        body: { name, description, permission },
        user,
        organizationId,
      },
      reply,
    ) => {
      assertCustomRolesLicensed();

      // Cannot update built-in (predefined or fixed) roles
      assertRoleIsNotBuiltIn(roleId, "update");

      // Check if role exists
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

      // Validate permissions if being changed
      if (permission) {
        // A role that already grants nothing may be saved as it is; a role
        // cannot be emptied.
        if (roleGrantsSomething(existingRole.permission)) {
          assertRoleGrantsSomething(permission);
        }
        const userPermissions = await getPermissionsForUserContext({
          userId: user.id,
          organizationId,
        });

        const validation = OrganizationRoleModel.validateRolePermissions(
          userPermissions,
          permission,
        );

        if (!validation.valid) {
          throw new ApiError(
            403,
            `You cannot grant permissions you don't have: ${validation.missingPermissions.join(", ")}`,
          );
        }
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

      return reply.send(normalizeRoleResponse(updated));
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
        authorize: async (role) => {
          assertRoleIsNotBuiltIn(role.role, "delete");
          const check = await OrganizationRoleModel.canDelete(
            role.id,
            organizationId,
          );
          if (!check.canDelete) {
            throw new ApiError(400, check.reason || "Cannot delete role");
          }
        },
        applyEach: async (role) => {
          await OrganizationRoleModel.delete(role.id, organizationId);
          OrganizationRoleModel.invalidatePermissionsCacheForRole(
            organizationId,
            role.role,
          );
        },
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
      // Check if role exists first
      const role = await OrganizationRoleModel.getById(roleId, organizationId);
      if (!role) {
        throw new ApiError(404, "Role not found");
      }
      assertRoleIsNotBuiltIn(role.role, "delete");

      // Check if role can be deleted
      const deleteCheck = await OrganizationRoleModel.canDelete(
        roleId,
        organizationId,
      );

      if (!deleteCheck.canDelete) {
        throw new ApiError(400, deleteCheck.reason || "Cannot delete role");
      }

      await OrganizationRoleModel.delete(roleId, organizationId);

      OrganizationRoleModel.invalidatePermissionsCacheForRole(
        organizationId,
        role.role,
      );

      return reply.send({ success: true });
    },
  );
};

export default customRoleRoutes;

// === Internal helpers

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
