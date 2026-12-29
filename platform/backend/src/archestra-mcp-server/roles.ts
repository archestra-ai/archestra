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
import {
  LabelWithDetailsSchema,
  type OrganizationRoleWithLabels,
} from "@/types";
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
  labels: z
    .array(LabelWithDetailsSchema)
    .describe("Key/value labels on a custom role."),
});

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
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

const GetRoleToolArgsSchema = z
  .object({
    id: PredefinedRoleNameOrCustomRoleIdSchema,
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
    labels: CreateRoleInputSchema.shape.labels,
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
    labels: UpdateRoleInputSchema.shape.labels,
  })
  .strict();

const DeleteRoleToolArgsSchema = z.object({ id: CustomRoleIdSchema }).strict();

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_LIST_ROLES_SHORT_NAME,
    title: "List Roles",
    description:
      "List the organization's roles, built-in and custom. Each role carries the permissions it grants.",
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
      "Create a custom role that grants a set of permissions. Custom roles are an enterprise feature. The role is refused when its name is taken or when it grants an action you do not hold.",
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
    description: `Delete a custom role. It is refused while a user, pending invitation, team or service account still holds the role. Built-in roles cannot be deleted.`,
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

function serializeRole(role: OrganizationRoleWithLabels) {
  return {
    id: role.id,
    role: role.role,
    name: role.name,
    description: role.description,
    permission: role.permission,
    predefined: role.predefined,
    createdAt: new Date(role.createdAt).toISOString(),
    updatedAt: role.updatedAt ? new Date(role.updatedAt).toISOString() : null,
    labels: role.labels,
  };
}
