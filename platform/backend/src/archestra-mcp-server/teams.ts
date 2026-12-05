import {
  TOOL_ADD_TEAM_EXTERNAL_GROUP_SHORT_NAME,
  TOOL_ADD_TEAM_MEMBER_SHORT_NAME,
  TOOL_CREATE_TEAM_SHORT_NAME,
  TOOL_DELETE_TEAM_SHORT_NAME,
  TOOL_EDIT_TEAM_SHORT_NAME,
  TOOL_GET_TEAM_SHORT_NAME,
  TOOL_LIST_TEAM_EXTERNAL_GROUPS_SHORT_NAME,
  TOOL_LIST_TEAM_MEMBERS_SHORT_NAME,
  TOOL_LIST_TEAMS_SHORT_NAME,
  TOOL_REMOVE_TEAM_EXTERNAL_GROUP_SHORT_NAME,
  TOOL_REMOVE_TEAM_MEMBER_SHORT_NAME,
  TOOL_UPDATE_TEAM_MEMBER_ROLE_SHORT_NAME,
} from "@archestra/shared";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { userHasPermission } from "@/auth/utils";
import logger from "@/logging";
import { TeamLabelModel, TeamModel } from "@/models";
import {
  addTeamExternalGroup,
  addTeamMember,
  createTeam,
  deleteTeam,
  getTeam,
  listTeamExternalGroups,
  listTeamMembers,
  removeTeamExternalGroup,
  removeTeamMember,
  updateTeam,
  updateTeamMemberRole,
} from "@/services/team";
import type {
  Team,
  TeamExternalGroup,
  TeamMember,
  TeamMemberListItem,
} from "@/types";
import { ApiError, TeamMemberRoleSchema, UuidIdSchema } from "@/types";
import { AgentLabelOutputSchema, LabelInputSchema } from "./agent-resources";
import {
  catchError,
  deduplicateLabels,
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";
import type { ArchestraContext } from "./types";

// === Constants ===

const TeamOutputItemSchema = z.object({
  id: z.string().describe("The team ID."),
  name: z.string().describe("The team name."),
  description: z.string().nullable().describe("The team description, if any."),
  roles: z
    .array(z.string())
    .describe(
      "Organization role identifiers assigned to the team and inherited by members of this team and its descendants.",
    ),
  parentId: z
    .string()
    .nullable()
    .describe("The parent team ID, or null when this is a root team."),
  organizationId: z.string().describe("The organization the team belongs to."),
  createdBy: z
    .string()
    .nullable()
    .describe("The ID of the user who created the team."),
  memberCount: z
    .number()
    .describe("The number of members currently in the team."),
  labels: z
    .array(AgentLabelOutputSchema)
    .describe("Key-value labels assigned to the team."),
  createdAt: z.string().describe("ISO timestamp when the team was created."),
  updatedAt: z
    .string()
    .describe("ISO timestamp when the team was last updated."),
});

const TeamMemberOutputItemSchema = z.object({
  id: z.string().describe("The team membership row ID."),
  teamId: z.string().describe("The team the membership belongs to."),
  userId: z.string().describe("The ID of the member user."),
  role: TeamMemberRoleSchema.describe(
    "The member's role within the team (admin or member).",
  ),
  syncedFromSso: z
    .boolean()
    .describe("Whether this membership is managed by SSO group sync."),
  name: z
    .string()
    .nullable()
    .optional()
    .describe("The member's display name, when available."),
  email: z.string().optional().describe("The member's email, when available."),
  createdAt: z
    .string()
    .describe("ISO timestamp when the membership was created."),
});

const CreateTeamToolArgsSchema = z
  .object({
    name: z
      .string()
      .min(1, "Team name is required")
      .max(256, "Team name must be at most 256 characters")
      .describe("The name of the team."),
    description: z
      .string()
      .optional()
      .describe("Optional human-readable description of the team."),
    roles: z
      .array(z.string().regex(/^[a-z0-9_]+$/))
      .max(100)
      .optional()
      .describe(
        "Organization role identifiers to assign to the team. Members of this team and its descendants inherit their permissions.",
      ),
    parent_id: UuidIdSchema.nullable()
      .optional()
      .describe("Optional parent team ID. Omit or pass null for a root team."),
    labels: z
      .array(LabelInputSchema)
      .optional()
      .describe(
        "Optional key-value labels to assign to the team for organization and categorization (e.g. cost-center, environment).",
      ),
  })
  .strict();

const GetTeamToolArgsSchema = z
  .object({
    id: UuidIdSchema.optional().describe("The ID of the team to fetch."),
    name: z
      .string()
      .optional()
      .describe("The name of the team to fetch (within the organization)."),
  })
  .strict()
  .superRefine((args, ctx) => {
    if (!args.id && !args.name) {
      ctx.addIssue({
        code: "custom",
        path: ["id"],
        message: "Provide either an id or a name to look up the team.",
      });
    }
  });

const EditTeamToolArgsSchema = z
  .object({
    id: UuidIdSchema.describe("The ID of the team to update."),
    name: z
      .string()
      .min(1)
      .max(256, "Team name must be at most 256 characters")
      .optional()
      .describe("Optional new team name."),
    description: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Optional new team description. Pass null to clear an existing description.",
      ),
    roles: z
      .array(z.string().regex(/^[a-z0-9_]+$/))
      .max(100)
      .optional()
      .describe(
        "Replace the team’s organization role identifiers. Members of this team and its descendants inherit their permissions. Pass [] to clear; omit to leave unchanged.",
      ),
    parent_id: UuidIdSchema.nullable()
      .optional()
      .describe(
        "Move the team under this parent. Pass null to move it to the root; omit to leave the hierarchy unchanged.",
      ),
    labels: z
      .array(LabelInputSchema)
      .optional()
      .describe(
        "Replace the team's labels with this set. Pass an empty array to remove all labels. Omit to leave labels unchanged.",
      ),
  })
  .strict();

const DeleteTeamToolArgsSchema = z
  .object({
    id: UuidIdSchema.describe("The ID of the team to delete."),
  })
  .strict();

const ListTeamMembersToolArgsSchema = z
  .object({
    team_id: UuidIdSchema.describe("The ID of the team whose members to list."),
  })
  .strict();

const AddTeamMemberToolArgsSchema = z
  .object({
    team_id: UuidIdSchema.describe("The ID of the team to add the member to."),
    user: z
      .string()
      .min(1)
      .describe(
        "The user to add, identified by their user ID or email address. The user must already belong to the organization.",
      ),
    role: TeamMemberRoleSchema.optional().describe(
      "The role to assign within the team. Defaults to 'member'.",
    ),
  })
  .strict();

const UpdateTeamMemberRoleToolArgsSchema = z
  .object({
    team_id: UuidIdSchema.describe("The ID of the team."),
    user_id: z.string().min(1).describe("The ID of the member user to update."),
    role: TeamMemberRoleSchema.describe(
      "The new role for the member (admin or member).",
    ),
  })
  .strict();

const RemoveTeamMemberToolArgsSchema = z
  .object({
    team_id: UuidIdSchema.describe("The ID of the team."),
    user_id: z
      .string()
      .min(1)
      .describe("The ID of the member user to remove from the team."),
  })
  .strict();

const TeamExternalGroupOutputItemSchema = z.object({
  id: z.string().describe("The Team Sync group link ID."),
  teamId: z.string().describe("The team the mapping belongs to."),
  groupIdentifier: z
    .string()
    .describe("The external identity provider group identifier."),
  identityProviderId: z
    .string()
    .nullable()
    .describe(
      "The identity provider the group is matched for, or null to match it from any provider.",
    ),
  role: TeamMemberRoleSchema.describe(
    "The team role members of this group receive.",
  ),
  createdAt: z.string().describe("ISO timestamp when the mapping was created."),
});

const ListTeamExternalGroupsToolArgsSchema = z
  .object({
    team_id: UuidIdSchema.describe(
      "The ID of the team whose Team Sync group links to list.",
    ),
  })
  .strict();

const AddTeamExternalGroupToolArgsSchema = z
  .object({
    team_id: UuidIdSchema.describe("The ID of the team to link the group to."),
    group_identifier: z
      .string()
      .min(1)
      .describe(
        "The external identity provider group identifier. Format varies by provider: LDAP Distinguished Name (e.g. cn=admins,ou=groups,dc=example,dc=com), OAuth/OIDC group name from the groups claim, SAML group attribute value, or Azure AD group object ID (GUID). Matched case-insensitively.",
      ),
    identity_provider_id: z
      .string()
      .min(1)
      .optional()
      .describe(
        "The ID of the identity provider to match the group for. Omit to match the group from any provider.",
      ),
    role: TeamMemberRoleSchema.optional().describe(
      "The team role members of this group receive: member (default) or admin.",
    ),
  })
  .strict();

const RemoveTeamExternalGroupToolArgsSchema = z
  .object({
    team_id: UuidIdSchema.describe("The ID of the team."),
    group_id: UuidIdSchema.optional().describe(
      "The ID of the Team Sync group link to remove.",
    ),
    group_identifier: z
      .string()
      .min(1)
      .optional()
      .describe(
        "The external group identifier to remove, as an alternative to group_id. Matched case-insensitively.",
      ),
  })
  .strict()
  .superRefine((args, ctx) => {
    if (!args.group_id && !args.group_identifier) {
      ctx.addIssue({
        code: "custom",
        path: ["group_id"],
        message:
          "Provide either a group_id or a group_identifier to remove the mapping.",
      });
    }
  });

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_CREATE_TEAM_SHORT_NAME,
    title: "Create Team",
    description:
      "Create a new team in the organization, optionally nested under a parent team and with key-value labels. Teams group users and control resource access.",
    schema: CreateTeamToolArgsSchema,
    outputSchema: z.object({ team: TeamOutputItemSchema }),
    async handler({ args, context }) {
      return handleCreateTeam({ args, context });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_TEAM_SHORT_NAME,
    title: "Get Team",
    description:
      "Retrieve a single team by its ID or name, including its current member count.",
    schema: GetTeamToolArgsSchema,
    outputSchema: z.object({ team: TeamOutputItemSchema }),
    async handler({ args, context }) {
      return handleGetTeam({ args, context });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_LIST_TEAMS_SHORT_NAME,
    title: "List Teams",
    description:
      "List all teams in the organization, optionally filtered by a name substring.",
    schema: z
      .object({
        name: z
          .string()
          .optional()
          .describe("Optional case-insensitive name substring to filter by."),
      })
      .strict(),
    outputSchema: z.object({ teams: z.array(TeamOutputItemSchema) }),
    async handler({ args, context }) {
      return handleListTeams({ args, context });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_EDIT_TEAM_SHORT_NAME,
    title: "Edit Team",
    description:
      "Update a team's name, description, parent, and/or labels. At least one field must be provided. Labels, when provided, replace the team's existing labels.",
    schema: EditTeamToolArgsSchema,
    outputSchema: z.object({ team: TeamOutputItemSchema }),
    async handler({ args, context }) {
      return handleEditTeam({ args, context });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_DELETE_TEAM_SHORT_NAME,
    title: "Delete Team",
    description:
      "Delete a team by ID. This also removes all of the team's memberships.",
    schema: DeleteTeamToolArgsSchema,
    outputSchema: z.object({ success: z.literal(true), id: z.string() }),
    async handler({ args, context }) {
      return handleDeleteTeam({ args, context });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_LIST_TEAM_MEMBERS_SHORT_NAME,
    title: "List Team Members",
    description: "List all members of a team along with their roles.",
    schema: ListTeamMembersToolArgsSchema,
    outputSchema: z.object({
      members: z.array(TeamMemberOutputItemSchema),
    }),
    async handler({ args, context }) {
      return handleListTeamMembers({ args, context });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_ADD_TEAM_MEMBER_SHORT_NAME,
    title: "Add Team Member",
    description:
      "Add an organization user to a team by user ID or email, optionally as an admin.",
    schema: AddTeamMemberToolArgsSchema,
    outputSchema: z.object({ member: TeamMemberOutputItemSchema }),
    async handler({ args, context }) {
      return handleAddTeamMember({ args, context });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_TEAM_MEMBER_ROLE_SHORT_NAME,
    title: "Update Team Member Role",
    description:
      "Change a team member's role between admin and member. The last admin of a team cannot be demoted.",
    schema: UpdateTeamMemberRoleToolArgsSchema,
    outputSchema: z.object({ member: TeamMemberOutputItemSchema }),
    async handler({ args, context }) {
      return handleUpdateTeamMemberRole({ args, context });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_REMOVE_TEAM_MEMBER_SHORT_NAME,
    title: "Remove Team Member",
    description:
      "Remove a member from a team. The last admin of a team cannot be removed.",
    schema: RemoveTeamMemberToolArgsSchema,
    outputSchema: z.object({
      success: z.literal(true),
      teamId: z.string(),
      userId: z.string(),
    }),
    async handler({ args, context }) {
      return handleRemoveTeamMember({ args, context });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_LIST_TEAM_EXTERNAL_GROUPS_SHORT_NAME,
    title: "List Team Sync Groups",
    description:
      "List the identity provider groups linked to a team for Team Sync, with the team role each grants. Requires an enterprise license.",
    schema: ListTeamExternalGroupsToolArgsSchema,
    outputSchema: z.object({
      externalGroups: z.array(TeamExternalGroupOutputItemSchema),
    }),
    async handler({ args, context }) {
      return handleListTeamExternalGroups({ args, context });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_ADD_TEAM_EXTERNAL_GROUP_SHORT_NAME,
    title: "Link Team Sync Group",
    description:
      "Link an identity provider group to a team for Team Sync: on each sign-in, people in the group join the team with the link's team role, and leave it once they leave the group. Requires an enterprise license.",
    schema: AddTeamExternalGroupToolArgsSchema,
    outputSchema: z.object({
      externalGroup: TeamExternalGroupOutputItemSchema,
    }),
    async handler({ args, context }) {
      return handleAddTeamExternalGroup({ args, context });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_REMOVE_TEAM_EXTERNAL_GROUP_SHORT_NAME,
    title: "Unlink Team Sync Group",
    description:
      "Unlink an identity provider group from a team's Team Sync, by link ID or by group identifier. Requires an enterprise license.",
    schema: RemoveTeamExternalGroupToolArgsSchema,
    outputSchema: z.object({
      success: z.literal(true),
      teamId: z.string(),
    }),
    async handler({ args, context }) {
      return handleRemoveTeamExternalGroup({ args, context });
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;

// === Exports ===

export const tools = registry.tools;

// === Internal helpers ===

/**
 * Whether the caller can manage every team in the org. Mirrors the REST route:
 * the org-level `team:update` permission is the "team manager" signal (held by
 * admins and custom roles granted it). MCP sessions carry no request headers,
 * so this resolves from the user's role permissions.
 */
async function isOrgTeamManager(context: ArchestraContext): Promise<boolean> {
  if (!context.userId || !context.organizationId) {
    return false;
  }
  return userHasPermission(
    context.userId,
    context.organizationId,
    "team",
    "update",
  );
}

function serializeExternalGroup(group: TeamExternalGroup) {
  return {
    id: group.id,
    teamId: group.teamId,
    groupIdentifier: group.groupIdentifier,
    identityProviderId: group.identityProviderId,
    role: group.role,
    createdAt: group.createdAt.toISOString(),
  };
}

function serializeTeam(team: Team, memberCount: number) {
  return {
    id: team.id,
    name: team.name,
    description: team.description ?? null,
    roles: team.roles,
    parentId: team.parentId,
    organizationId: team.organizationId,
    createdBy: team.createdBy ?? null,
    memberCount,
    labels: (team.labels ?? []).map((label) => ({
      key: label.key,
      value: label.value,
    })),
    createdAt: team.createdAt.toISOString(),
    updatedAt: team.updatedAt.toISOString(),
  };
}

/**
 * Human-readable `\nLabels: ...` suffix for a serialized team's text summary,
 * or an empty string when the team has no labels.
 */
function formatLabelsLine(labels: Array<{ key: string; value: string }>) {
  if (labels.length === 0) {
    return "";
  }
  const formatted = labels
    .map((label) => `${label.key}: ${label.value}`)
    .join(", ");
  return `\nLabels: ${formatted}`;
}

function serializeMember(member: TeamMember | TeamMemberListItem) {
  return {
    id: member.id,
    teamId: member.teamId,
    userId: member.userId,
    role: member.role,
    syncedFromSso: member.syncedFromSso,
    name: "name" in member ? member.name : undefined,
    email: "email" in member ? member.email : undefined,
    createdAt: member.createdAt.toISOString(),
  };
}

async function handleCreateTeam(params: {
  args: z.infer<typeof CreateTeamToolArgsSchema>;
  context: ArchestraContext;
}): Promise<CallToolResult> {
  const { args, context } = params;
  logger.info(
    { agentId: context.agent.id, createTeamArgs: args },
    "create_team tool called",
  );
  const caller = toolCaller(context);
  if (!caller) return errorResult(NO_CALLER_MESSAGE);
  return callService("creating team", async () => {
    const team = await createTeam({
      ...caller,
      body: {
        name: args.name,
        description: args.description,
        parentId: args.parent_id,
        labels: args.labels ? deduplicateLabels(args.labels) : undefined,
        roles: args.roles,
      },
    });
    // A freshly created team has exactly one member: its creator, added as a
    // team admin by TeamModel.create.
    const serialized = serializeTeam(team, team.members?.length ?? 0);
    return structuredSuccessResult(
      { team: serialized },
      `Successfully created team.\n\nTeam ID: ${serialized.id}\nName: ${serialized.name}${
        serialized.description ? `\nDescription: ${serialized.description}` : ""
      }${formatLabelsLine(serialized.labels)}`,
    );
  });
}

async function handleGetTeam(params: {
  args: z.infer<typeof GetTeamToolArgsSchema>;
  context: ArchestraContext;
}): Promise<CallToolResult> {
  const { args, context } = params;
  logger.info(
    { agentId: context.agent.id, getTeamArgs: args },
    "get_team tool called",
  );
  const caller = toolCaller(context);
  if (!caller) return errorResult(NO_CALLER_MESSAGE);
  return callService("getting team", async () => {
    // A name is looked up first; a team the caller cannot read then answers
    // the same as one that does not exist.
    const id =
      args.id ??
      (args.name
        ? (await TeamModel.findByName(args.name, caller.organizationId))?.id
        : undefined);
    if (!id) throw new ApiError(404, "Team not found");
    const team = await getTeam({ ...caller, id, includeMembers: true });
    const serialized = serializeTeam(team, team.members?.length ?? 0);
    return structuredSuccessResult(
      { team: serialized },
      `Team ID: ${serialized.id}\nName: ${serialized.name}${
        serialized.description ? `\nDescription: ${serialized.description}` : ""
      }\nMembers: ${serialized.memberCount}${formatLabelsLine(serialized.labels)}`,
    );
  });
}

async function handleListTeams(params: {
  args: { name?: string };
  context: ArchestraContext;
}): Promise<CallToolResult> {
  const { args, context } = params;
  logger.info(
    { agentId: context.agent.id, listTeamsArgs: args },
    "list_teams tool called",
  );

  if (!context.organizationId) {
    return errorResult("Organization context not available.");
  }

  try {
    // Non-manager visibility filtering below relies on `findByOrganization`
    // hydrating each team's `members` relation.
    const teams = await TeamModel.findByOrganization(context.organizationId);
    // Org-level team managers see every team; everyone else only the teams
    // they belong to (mirrors the REST GET /api/teams behavior).
    const isManager = await isOrgTeamManager(context);
    const visible = isManager
      ? teams
      : teams.filter((team) =>
          team.members?.some((member) => member.userId === context.userId),
        );

    const nameFilter = args.name?.toLowerCase();
    const filtered = nameFilter
      ? visible.filter((team) => team.name.toLowerCase().includes(nameFilter))
      : visible;

    // findByOrganization hydrates members but not labels; batch-fetch them.
    const labelsByTeam = await TeamLabelModel.getLabelsForTeams(
      filtered.map((team) => team.id),
    );
    const serialized = filtered.map((team) =>
      serializeTeam(
        { ...team, labels: labelsByTeam.get(team.id) ?? [] },
        team.members?.length ?? 0,
      ),
    );

    if (serialized.length === 0) {
      return structuredSuccessResult(
        { teams: [] },
        args.name
          ? `No teams found matching "${args.name}".`
          : "No teams found.",
      );
    }

    const formatted = serialized
      .map(
        (team) =>
          `**${team.name}** (ID: ${team.id}) — ${team.memberCount} member(s)`,
      )
      .join("\n");

    return structuredSuccessResult(
      { teams: serialized },
      `Found ${serialized.length} team(s):\n\n${formatted}`,
    );
  } catch (error) {
    return catchError(error, "listing teams");
  }
}

async function handleEditTeam(params: {
  args: z.infer<typeof EditTeamToolArgsSchema>;
  context: ArchestraContext;
}): Promise<CallToolResult> {
  const { args, context } = params;
  logger.info(
    { agentId: context.agent.id, editTeamArgs: args },
    "edit_team tool called",
  );
  const caller = toolCaller(context);
  if (!caller) return errorResult(NO_CALLER_MESSAGE);
  if (
    args.name === undefined &&
    args.description === undefined &&
    args.parent_id === undefined &&
    args.labels === undefined &&
    args.roles === undefined
  ) {
    return errorResult("No fields provided to update.");
  }
  return callService("updating team", async () => {
    const updated = await updateTeam({
      ...caller,
      id: args.id,
      body: {
        ...(args.roles !== undefined ? { roles: args.roles } : {}),
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.description !== undefined
          ? { description: args.description }
          : {}),
        ...(args.parent_id !== undefined ? { parentId: args.parent_id } : {}),
        ...(args.labels !== undefined
          ? { labels: deduplicateLabels(args.labels) }
          : {}),
      },
    });
    const serialized = serializeTeam(updated, updated.members?.length ?? 0);
    return structuredSuccessResult(
      { team: serialized },
      `Successfully updated team.\n\nTeam ID: ${serialized.id}\nName: ${serialized.name}${
        serialized.description ? `\nDescription: ${serialized.description}` : ""
      }${formatLabelsLine(serialized.labels)}`,
    );
  });
}

async function handleDeleteTeam(params: {
  args: z.infer<typeof DeleteTeamToolArgsSchema>;
  context: ArchestraContext;
}): Promise<CallToolResult> {
  const { args, context } = params;
  logger.info(
    { agentId: context.agent.id, deleteTeamArgs: args },
    "delete_team tool called",
  );
  const caller = toolCaller(context);
  if (!caller) return errorResult(NO_CALLER_MESSAGE);
  return callService("deleting team", async () => {
    await deleteTeam({ ...caller, id: args.id });
    return structuredSuccessResult(
      { success: true, id: args.id },
      `Successfully deleted team with ID: ${args.id}`,
    );
  });
}

async function handleListTeamMembers(params: {
  args: z.infer<typeof ListTeamMembersToolArgsSchema>;
  context: ArchestraContext;
}): Promise<CallToolResult> {
  const { args, context } = params;
  logger.info(
    { agentId: context.agent.id, listTeamMembersArgs: args },
    "list_team_members tool called",
  );
  const caller = toolCaller(context);
  if (!caller) return errorResult(NO_CALLER_MESSAGE);
  return callService("listing team members", async () => {
    const team = await getTeam({
      ...caller,
      id: args.team_id,
      includeMembers: false,
    });
    const members = await listTeamMembers({ ...caller, id: args.team_id });
    const serialized = members.map(serializeMember);
    if (serialized.length === 0) {
      return structuredSuccessResult(
        { members: [] },
        `Team "${team.name}" has no members.`,
      );
    }
    const formatted = serialized
      .map(
        (member) =>
          `- ${member.name ?? member.email ?? member.userId} (${member.userId}) — ${member.role}`,
      )
      .join("\n");
    return structuredSuccessResult(
      { members: serialized },
      `Team "${team.name}" has ${serialized.length} member(s):\n\n${formatted}`,
    );
  });
}

async function handleAddTeamMember(params: {
  args: z.infer<typeof AddTeamMemberToolArgsSchema>;
  context: ArchestraContext;
}): Promise<CallToolResult> {
  const { args, context } = params;
  logger.info(
    { agentId: context.agent.id, addTeamMemberArgs: args },
    "add_team_member tool called",
  );
  const caller = toolCaller(context);
  if (!caller) return errorResult(NO_CALLER_MESSAGE);
  return callService("adding team member", async () => {
    const { team, member } = await addTeamMember({
      ...caller,
      id: args.team_id,
      member: { userIdOrEmail: args.user },
      role: args.role,
    });
    const serialized = serializeMember(member);
    return structuredSuccessResult(
      { member: serialized },
      `Successfully added ${args.user} to team "${team.name}" as ${serialized.role}.`,
    );
  });
}

async function handleUpdateTeamMemberRole(params: {
  args: z.infer<typeof UpdateTeamMemberRoleToolArgsSchema>;
  context: ArchestraContext;
}): Promise<CallToolResult> {
  const { args, context } = params;
  logger.info(
    { agentId: context.agent.id, updateTeamMemberRoleArgs: args },
    "update_team_member_role tool called",
  );
  const caller = toolCaller(context);
  if (!caller) return errorResult(NO_CALLER_MESSAGE);
  return callService("updating team member role", async () => {
    const { team, member } = await updateTeamMemberRole({
      ...caller,
      id: args.team_id,
      memberUserId: args.user_id,
      role: args.role,
    });
    const serialized = serializeMember(member);
    return structuredSuccessResult(
      { member: serialized },
      `Successfully updated member ${args.user_id} in team "${team.name}" to ${serialized.role}.`,
    );
  });
}

async function handleRemoveTeamMember(params: {
  args: z.infer<typeof RemoveTeamMemberToolArgsSchema>;
  context: ArchestraContext;
}): Promise<CallToolResult> {
  const { args, context } = params;
  logger.info(
    { agentId: context.agent.id, removeTeamMemberArgs: args },
    "remove_team_member tool called",
  );
  const caller = toolCaller(context);
  if (!caller) return errorResult(NO_CALLER_MESSAGE);
  return callService("removing team member", async () => {
    const team = await removeTeamMember({
      ...caller,
      id: args.team_id,
      memberUserId: args.user_id,
    });
    return structuredSuccessResult(
      { success: true, teamId: args.team_id, userId: args.user_id },
      `Successfully removed member ${args.user_id} from team "${team.name}".`,
    );
  });
}

async function handleListTeamExternalGroups(params: {
  args: z.infer<typeof ListTeamExternalGroupsToolArgsSchema>;
  context: ArchestraContext;
}): Promise<CallToolResult> {
  const { args, context } = params;
  logger.info(
    { agentId: context.agent.id, listTeamExternalGroupsArgs: args },
    "list_team_external_groups tool called",
  );
  const caller = toolCaller(context);
  if (!caller) return errorResult(NO_CALLER_MESSAGE);
  return callService("listing team external groups", async () => {
    const groups = await listTeamExternalGroups({
      ...caller,
      id: args.team_id,
    });
    const serialized = groups.map(serializeExternalGroup);
    if (serialized.length === 0) {
      return structuredSuccessResult(
        { externalGroups: [] },
        `Team ${args.team_id} has no Team Sync group links.`,
      );
    }
    const formatted = serialized
      .map((group) => `- ${group.groupIdentifier} (ID: ${group.id})`)
      .join("\n");
    return structuredSuccessResult(
      { externalGroups: serialized },
      `Team ${args.team_id} has ${serialized.length} Team Sync group link(s):\n\n${formatted}`,
    );
  });
}

async function handleAddTeamExternalGroup(params: {
  args: z.infer<typeof AddTeamExternalGroupToolArgsSchema>;
  context: ArchestraContext;
}): Promise<CallToolResult> {
  const { args, context } = params;
  logger.info(
    { agentId: context.agent.id, addTeamExternalGroupArgs: args },
    "add_team_external_group tool called",
  );
  const caller = toolCaller(context);
  if (!caller) return errorResult(NO_CALLER_MESSAGE);
  return callService("adding team external group", async () => {
    const { team, externalGroup } = await addTeamExternalGroup({
      ...caller,
      id: args.team_id,
      body: {
        groupIdentifier: args.group_identifier,
        identityProviderId: args.identity_provider_id ?? null,
        role: args.role ?? "member",
      },
    });
    const serialized = serializeExternalGroup(externalGroup);
    return structuredSuccessResult(
      { externalGroup: serialized },
      `Linked group "${serialized.groupIdentifier}" to team "${team.name}" as ${serialized.role}.\n\nLink ID: ${serialized.id}`,
    );
  });
}

async function handleRemoveTeamExternalGroup(params: {
  args: z.infer<typeof RemoveTeamExternalGroupToolArgsSchema>;
  context: ArchestraContext;
}): Promise<CallToolResult> {
  const { args, context } = params;
  logger.info(
    { agentId: context.agent.id, removeTeamExternalGroupArgs: args },
    "remove_team_external_group tool called",
  );
  const caller = toolCaller(context);
  if (!caller) return errorResult(NO_CALLER_MESSAGE);
  return callService("removing team external group", async () => {
    // Schema validation guarantees one of group_id/group_identifier is set.
    const team = await removeTeamExternalGroup({
      ...caller,
      id: args.team_id,
      group: args.group_id
        ? { groupId: args.group_id }
        : { groupIdentifier: args.group_identifier ?? "" },
    });
    return structuredSuccessResult(
      { success: true, teamId: args.team_id },
      `Successfully unlinked the group from team "${team.name}".`,
    );
  });
}
