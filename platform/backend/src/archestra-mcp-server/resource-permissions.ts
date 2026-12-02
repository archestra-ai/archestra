import {
  ManagedResourceSchema,
  ResourcePermissionScopeSchema,
  TOOL_GET_RESOURCE_PERMISSIONS_SHORT_NAME,
  TOOL_UPDATE_RESOURCE_PERMISSIONS_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import { ResourcePermissions } from "@/services/resource-permissions";
import { ApiError } from "@/types";
import {
  ResourcePermissionsResponseSchema,
  UpdateResourcePermissionPolicySchema,
} from "@/types/resource-permission";
import {
  catchError,
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import type { ArchestraContext } from "./types";

// === Constants ===

const ResourceArgSchema = ManagedResourceSchema.describe(
  "The type of object the grants are for, for example agent, skill or project.",
);

const ScopeArgSchema = ResourcePermissionScopeSchema.describe(
  'One object\'s ID, or "*" for the grants that reach every object of this type (the organization default).',
);

const GetResourcePermissionsToolArgsSchema = z
  .object({
    resource: ResourceArgSchema,
    scope: ScopeArgSchema.default("*"),
  })
  .strict();

const UpdateResourcePermissionsToolArgsSchema = z
  .object({
    resource: ResourceArgSchema,
    scope: ScopeArgSchema,
    revision: UpdateResourcePermissionPolicySchema.shape.revision.describe(
      `The revision ${TOOL_GET_RESOURCE_PERMISSIONS_SHORT_NAME} returned. The update is refused when the grants changed since.`,
    ),
    grants: UpdateResourcePermissionPolicySchema.shape.grants.describe(
      'The complete list of direct grants. It replaces the current list: a recipient left out loses its direct grant. Each grant names one subject (a user, team, service account or role by ID, or the whole organization as { type: "organization", id: "*" }) and its actions.',
    ),
  })
  .strict();

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_GET_RESOURCE_PERMISSIONS_SHORT_NAME,
    title: "Get Resource Permissions",
    description: `Read who may reach one object, or every object of a type: the direct grants, the grants inherited from the organization default, the caller's own actions, and the revision ${TOOL_UPDATE_RESOURCE_PERMISSIONS_SHORT_NAME} needs. Pass scope "*" (the default) for the organization default of a type, which the Permissions dialog on each list page edits. Reading an organization default requires the accessPolicies:read permission; reading one object's grants requires read or manage access to that object.`,
    schema: GetResourcePermissionsToolArgsSchema,
    outputSchema: ResourcePermissionsResponseSchema,
    async handler({ args, context }) {
      const caller = requireCaller(context);
      if (!caller) return errorResult(NO_USER_CONTEXT_MESSAGE);
      try {
        return structuredSuccessResult(
          await ResourcePermissions.getPolicy({
            resource: args.resource,
            scope: args.scope,
            ...caller,
          }),
        );
      } catch (error) {
        if (error instanceof ApiError) return errorResult(error.message);
        return catchError(error, "reading resource permissions");
      }
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_RESOURCE_PERMISSIONS_SHORT_NAME,
    title: "Update Resource Permissions",
    description: `Replace the direct grants on one object, or on every object of a type with scope "*" (the organization default). Read the current grants and revision with ${TOOL_GET_RESOURCE_PERMISSIONS_SHORT_NAME} first, change that list, and send all of it back: grants left out are revoked. Changing an organization default requires the accessPolicies:update permission; changing one object's grants requires manage-permissions on it. The update is refused when it would leave nobody able to manage access.`,
    schema: UpdateResourcePermissionsToolArgsSchema,
    outputSchema: ResourcePermissionsResponseSchema,
    async handler({ args, context }) {
      const caller = requireCaller(context);
      if (!caller) return errorResult(NO_USER_CONTEXT_MESSAGE);
      try {
        return structuredSuccessResult(
          await ResourcePermissions.updatePolicy({
            resource: args.resource,
            scope: args.scope,
            revision: args.revision,
            grants: args.grants,
            ...caller,
          }),
        );
      } catch (error) {
        if (error instanceof ApiError) return errorResult(error.message);
        return catchError(error, "updating resource permissions");
      }
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;

// === Internal helpers ===

const NO_USER_CONTEXT_MESSAGE =
  "Permissions are read and changed as a user or service account. This credential carries neither.";

/**
 * Grants are resolved for one principal, so a credential with no user (an
 * organization or team token) cannot read or change them.
 */
function requireCaller(
  context: ArchestraContext,
): { userId: string; organizationId: string } | null {
  if (!context.userId || !context.organizationId) return null;
  return { userId: context.userId, organizationId: context.organizationId };
}
