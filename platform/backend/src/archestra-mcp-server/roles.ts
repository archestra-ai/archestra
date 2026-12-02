import {
  PermissionsSchema,
  TOOL_CREATE_ROLE_SHORT_NAME,
  TOOL_DELETE_ROLE_SHORT_NAME,
  TOOL_GET_ROLE_SHORT_NAME,
  TOOL_LIST_ROLES_SHORT_NAME,
  TOOL_UPDATE_ROLE_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import {
  CreateRoleInputSchema,
  createRole,
  deleteRole,
  UpdateRoleInputSchema,
  updateRole,
} from "@/services/custom-role";
import {
  CustomRoleIdSchema,
  getRole,
  listRoles,
  PredefinedRoleNameOrCustomRoleIdSchema,
} from "@/services/organization-role";
import type { OrganizationRole } from "@/types";
import { OrganizationRoleUsageSchema } from "@/types/role";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";

// === Constants ===

const RoleOutputSchema = z.object({
  id: z
    .string()
    .describe("The role's ID: a built-in role's name, or a custom role's ID."),
  role: z
    .string()
    .describe(
      "The identifier that member, team and service account assignments store.",
    ),
  name: z.string(),
  description: z.string().nullable(),
  permission: PermissionsSchema.describe(
    "The actions the role grants, by resource.",
  ),
  predefined: z
    .boolean()
    .describe("True for a built-in role, which cannot be changed or deleted."),
  createdAt: z.string().describe("ISO timestamp when the role was created."),
  updatedAt: z.string().nullable(),
  usage: OrganizationRoleUsageSchema.optional().describe(
    "Who holds the role, by kind. A custom role can be deleted only when every count is zero.",
  ),
});

const WithUsageArgSchema = z
  .boolean()
  .default(false)
  .describe(
    "Include usage: how many users, pending invitations, teams and service accounts hold the role.",
  );

const ListRolesToolArgsSchema = z
  .object({
    name: z
      .string()
      .optional()
      .describe("Keep the roles whose name contains this text."),
    kind: z
      .enum(["custom"])
      .optional()
      .describe("Pass custom to leave out the built-in roles."),
    with_usage: WithUsageArgSchema,
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

const GetRoleToolArgsSchema = z
  .object({
    id: PredefinedRoleNameOrCustomRoleIdSchema,
    with_usage: WithUsageArgSchema,
  })
  .strict();

const PermissionArgDescription =
  'The actions the role grants, by resource, for example { agent: ["read", "update"] }. You can grant only actions you hold yourself.';

const CreateRoleToolArgsSchema = z
  .object({
    name: CreateRoleInputSchema.shape.name,
    description: CreateRoleInputSchema.shape.description,
    permission: CreateRoleInputSchema.shape.permission.describe(
      PermissionArgDescription,
    ),
  })
  .strict();

const UpdateRoleToolArgsSchema = z
  .object({
    id: CustomRoleIdSchema,
    name: UpdateRoleInputSchema.shape.name,
    description: UpdateRoleInputSchema.shape.description,
    permission: UpdateRoleInputSchema.shape.permission.describe(
      `${PermissionArgDescription} It replaces the role's whole permission set.`,
    ),
  })
  .strict();

const DeleteRoleToolArgsSchema = z.object({ id: CustomRoleIdSchema }).strict();

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_LIST_ROLES_SHORT_NAME,
    title: "List Roles",
    description:
      "List the organization's roles: the built-in ones and, for a caller who can create roles, the custom ones. Each role carries the permissions it grants.",
    schema: ListRolesToolArgsSchema,
    outputSchema: z.object({
      roles: z.array(RoleOutputSchema),
      total: z.number().describe("How many roles match, across all pages."),
    }),
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("listing roles", async () => {
        const result = await listRoles({
          caller,
          limit: args.limit,
          offset: args.offset,
          name: args.name,
          customOnly: args.kind === "custom",
          withUsage: args.with_usage,
        });
        return structuredSuccessResult({
          roles: result.data.map(serializeRole),
          total: result.total,
        });
      });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_ROLE_SHORT_NAME,
    title: "Get Role",
    description:
      "Read one role by built-in name (for example admin) or custom role ID, with the permissions it grants.",
    schema: GetRoleToolArgsSchema,
    outputSchema: RoleOutputSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("reading the role", async () =>
        structuredSuccessResult(
          serializeRole(
            await getRole({
              organizationId: caller.organizationId,
              roleId: args.id,
              withUsage: args.with_usage,
            }),
          ),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_CREATE_ROLE_SHORT_NAME,
    title: "Create Role",
    description:
      "Create a custom role that grants a set of permissions. Custom roles are an enterprise feature. The role is refused when it grants nothing, when its name is taken, or when it grants an action you do not hold.",
    schema: CreateRoleToolArgsSchema,
    outputSchema: RoleOutputSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("creating the role", async () =>
        structuredSuccessResult(
          serializeRole(await createRole({ caller, input: args })),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_ROLE_SHORT_NAME,
    title: "Update Role",
    description: `Rename a custom role, change its description, or replace its permissions. Read the role with ${TOOL_GET_ROLE_SHORT_NAME} first: permission replaces the whole set, and everyone who holds the role is affected at once. Built-in roles cannot be changed.`,
    schema: UpdateRoleToolArgsSchema,
    outputSchema: RoleOutputSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      const { id, ...input } = args;
      return callService("updating the role", async () =>
        structuredSuccessResult(
          serializeRole(await updateRole({ caller, roleId: id, input })),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_DELETE_ROLE_SHORT_NAME,
    title: "Delete Role",
    description: `Delete a custom role. It is refused while a user, pending invitation, team or service account still holds the role; ${TOOL_GET_ROLE_SHORT_NAME} with with_usage shows who does. Built-in roles cannot be deleted.`,
    schema: DeleteRoleToolArgsSchema,
    outputSchema: z.object({ success: z.literal(true), id: z.string() }),
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("deleting the role", async () => {
        await deleteRole({
          organizationId: caller.organizationId,
          roleId: args.id,
        });
        return structuredSuccessResult({ success: true as const, id: args.id });
      });
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;

// === Internal helpers ===

function serializeRole(role: OrganizationRole) {
  return {
    id: role.id,
    role: role.role,
    name: role.name,
    description: role.description,
    permission: role.permission,
    predefined: role.predefined,
    createdAt: new Date(role.createdAt).toISOString(),
    updatedAt: role.updatedAt ? new Date(role.updatedAt).toISOString() : null,
    ...(role.usage ? { usage: role.usage } : {}),
  };
}
