import { calculatePaginationMeta } from "@archestra/shared";
import type { z } from "zod";
import {
  assertLabelsWritable,
  assertNotManaged,
} from "@/auth/iac-managed-lock";
import { userHasPermission } from "@/auth/utils";
import { enterpriseTier } from "@/enterprise-tier";
import logger from "@/logging";
import { MemberModel, TeamLabelModel, TeamModel } from "@/models";
import ResourcePermissionSubjectModel from "@/models/resource-permission-subject";
import {
  validateInheritedTeamRoles,
  validateNewTeamMembership,
  validateTeamRoles,
} from "@/services/role-assignment";
import {
  canManageTeam,
  canReadTeam,
  cleanupCredentialSourcesAfterMemberRemoval,
  getTeamForOrg,
  holdsTeamGrant,
  validateTeamParent,
} from "@/services/team-authorization";
import {
  type AddTeamExternalGroupBodySchema,
  ApiError,
  type CreateTeamBodySchema,
  type UpdateTeamBodySchema,
} from "@/types";
import { isUniqueConstraintError } from "@/utils/db";

type TeamCaller = { userId: string; organizationId: string };

const TEAM_SYNC_ENTERPRISE_MESSAGE =
  "Team Sync is an enterprise feature. Please contact sales@archestra.ai to enable it.";

/**
 * Whether the caller manages every team of the organization (team:update).
 *
 * This is deliberately NOT team:create. Creating a team says nothing about
 * the teams the caller does not belong to, so reading it as blanket
 * administration let a role holding only team:read + team:create manage
 * membership on — and reach the tokens of — every other team. Callers who
 * were given edit access to one team still pass via the grant branch inside
 * canManageTeam.
 */
const isOrgTeamManager = (caller: TeamCaller) =>
  userHasPermission(caller.userId, caller.organizationId, "team", "update");

/**
 * Teams the caller may see: all of them for a team manager, else the ones
 * they belong to and the ones they were given read access to.
 */
export async function listTeams(
  params: TeamCaller & {
    limit: number;
    offset: number;
    name?: string;
    labels?: Record<string, string[]>;
    /** Only the caller's teams, even for a team manager. */
    mine?: boolean;
    /** Only the teams the caller has edit access to, member or not. */
    managed?: boolean;
    includeRelations?: boolean;
    includeMembers?: boolean;
  },
) {
  const { userId, organizationId, mine, managed, ...page } = params;
  const { limit, offset } = page;
  const subjects = async () =>
    (
      await ResourcePermissionSubjectModel.resolvePrincipal({
        userId,
        organizationId,
      })
    ).subjects;
  // Anyone passing ?mine only sees teams they belong to.
  const result = mine
    ? await TeamModel.getUserTeamsPaginated({ userId, ...page })
    : managed
      ? await TeamModel.findByOrganizationPaginated({
          organizationId,
          ...page,
          managedBy: { subjects: await subjects() },
        })
      : await TeamModel.findByOrganizationPaginated({
          organizationId,
          ...page,
          // Organization-level team managers see all teams in the organization.
          readableBy: (await isOrgTeamManager(params))
            ? undefined
            : { userId, subjects: await subjects() },
        });
  return {
    data: result.data,
    pagination: calculatePaginationMeta(result.total, { limit, offset }),
  };
}

export async function createTeam(
  params: TeamCaller & { body: z.infer<typeof CreateTeamBodySchema> },
) {
  const { userId, organizationId } = params;
  const { name, description, parentId, labels, roles } = params.body;
  await assertLabelsWritable({
    organizationId,
    kind: "team",
    currentIds: [],
    nextLabels: labels,
  });
  await validateTeamRoles({ roles, organizationId, userId });
  await assertValidTeamParent({ parentId: parentId ?? null, organizationId });
  await validateInheritedTeamRoles({
    teamId: parentId,
    organizationId,
    userId,
  });
  if (
    parentId &&
    !(await canManageTeam({
      isOrgTeamManager: await isOrgTeamManager(params),
      userId,
      organizationId,
      teamId: parentId,
    }))
  ) {
    throw new ApiError(
      403,
      "You can only create a child under a team you can manage",
    );
  }
  return TeamModel.create({
    name,
    description,
    organizationId,
    createdBy: userId,
    parentId,
    labels,
    roles,
  });
}

/** A team the caller may read, with its labels. */
export async function getTeam(
  params: TeamCaller & { id: string; includeMembers?: boolean },
) {
  const team = await findReadableTeam({
    ...params,
    teamId: params.id,
    includeMembers: params.includeMembers ?? true,
  });
  const labels = await TeamLabelModel.getLabelsForTeam(params.id);
  return { ...team, labels };
}

/** Team managers and holders of edit access may edit it; moving it is the former's. */
export async function updateTeam(
  params: TeamCaller & {
    id: string;
    /** A null description clears it. */
    body: Omit<z.infer<typeof UpdateTeamBodySchema>, "description"> & {
      description?: string | null;
    };
  },
) {
  const { userId, organizationId, id, body } = params;
  // Verify the team exists and belongs to the user's organization
  const existingTeam = await TeamModel.findById(id, { includeMembers: false });
  if (!existingTeam || existingTeam.organizationId !== organizationId) {
    throw new ApiError(404, "Team not found");
  }

  const canUpdateTeams = await isOrgTeamManager(params);
  if (
    !(await canManageTeam({
      isOrgTeamManager: canUpdateTeams,
      userId,
      organizationId,
      teamId: id,
    }))
  ) {
    throw new ApiError(403, "You are not authorized to update this team");
  }
  await assertNotManaged({ organizationId, kind: "team", ids: [id] });
  await assertLabelsWritable({
    organizationId,
    kind: "team",
    currentIds: [id],
    nextLabels: body.labels,
  });

  if (body.parentId !== undefined) {
    if (body.parentId !== existingTeam.parentId && !canUpdateTeams) {
      throw new ApiError(
        403,
        "Changing a team's parent requires organization team management permission.",
      );
    }
    await assertValidTeamParent({
      teamId: id,
      parentId: body.parentId,
      organizationId,
    });
  }

  await validateTeamRoles({ roles: body.roles, organizationId, userId });
  await validateInheritedTeamRoles({
    teamId: body.parentId,
    organizationId,
    userId,
  });
  const team = await TeamModel.update(id, body);

  if (!team) {
    throw new ApiError(404, "Team not found");
  }
  return team;
}

/**
 * Deletes a team of the organization; needs team:delete, or delete access to
 * this team. Returns it as it was.
 */
export async function deleteTeam(params: TeamCaller & { id: string }) {
  const { userId, organizationId, id } = params;
  // Verify the team exists and belongs to the user's organization
  const existingTeam = await TeamModel.findById(id, { includeMembers: false });
  if (!existingTeam || existingTeam.organizationId !== organizationId) {
    throw new ApiError(404, "Team not found");
  }
  if (
    !(await userHasPermission(userId, organizationId, "team", "delete")) &&
    !(await holdsTeamGrant({
      userId,
      organizationId,
      teamId: id,
      action: "delete",
    }))
  ) {
    throw new ApiError(403, "You are not authorized to delete this team");
  }
  await assertNotManaged({ organizationId, kind: "team", ids: [id] });
  if (!(await TeamModel.delete(id))) {
    throw new ApiError(404, "Team not found");
  }
  return existingTeam;
}

export async function listTeamMembers(params: TeamCaller & { id: string }) {
  await findReadableTeam({
    ...params,
    teamId: params.id,
    includeMembers: false,
  });
  return TeamModel.getTeamMembersWithUsers(params.id);
}

/** One page of a readable team's members, ordered by name. */
export async function listTeamMembersPage(
  params: TeamCaller &
    Parameters<typeof TeamModel.getTeamMembersWithUsersPaginated>[0],
) {
  const { userId, organizationId, ...page } = params;
  await findReadableTeam({
    userId,
    organizationId,
    teamId: page.teamId,
    includeMembers: false,
  });
  const result = await TeamModel.getTeamMembersWithUsersPaginated(page);
  return {
    data: result.data,
    pagination: calculatePaginationMeta(result.total, page),
  };
}

/**
 * Adds a member of the organization to a team the caller manages. The member
 * is named by user id, or by id or email; the name is resolved only after the
 * caller is known to manage the team.
 */
export async function addTeamMember(
  params: TeamCaller & {
    id: string;
    member: { userId: string } | { userIdOrEmail: string };
  },
) {
  const { userId, organizationId, id, member } = params;
  const team = await findManageableTeam({
    ...params,
    action: "manage team members",
  });

  const memberUserId =
    "userId" in member
      ? (await MemberModel.getByUserId(member.userId, organizationId))?.userId
      : (
          await MemberModel.findByIdOrEmail(
            member.userIdOrEmail,
            organizationId,
          )
        )?.id;
  if (!memberUserId) {
    throw new ApiError(404, "User not found in this organization");
  }
  if (await TeamModel.isUserInTeam(id, memberUserId)) {
    throw new ApiError(409, "User is already a member of this team");
  }
  await validateNewTeamMembership({ teamId: id, organizationId, userId });
  try {
    return { team, member: await TeamModel.addMember(id, memberUserId) };
  } catch (error) {
    // Another request added the same member after the check above.
    if (
      isUniqueConstraintError(error, "team_member_team_id_user_id_unique_idx")
    ) {
      throw new ApiError(409, "User is already a member of this team");
    }
    throw error;
  }
}

export async function removeTeamMember(
  params: TeamCaller & { id: string; memberUserId: string },
) {
  const { organizationId, id, memberUserId } = params;
  const team = await findManageableTeam({
    ...params,
    action: "manage team members",
  });
  if (!(await TeamModel.removeMember(id, memberUserId))) {
    throw new ApiError(404, "Team member not found");
  }

  // Clean up invalid credential sources (personal tokens) for this user
  // if they no longer have access to agents through other teams
  try {
    const cleanedCount = await cleanupCredentialSourcesAfterMemberRemoval({
      removedUserId: memberUserId,
      teamId: id,
      organizationId,
    });
    if (cleanedCount > 0) {
      logger.info(
        `Cleaned up ${cleanedCount} invalid credential sources for user ${memberUserId}`,
      );
    }
  } catch (cleanupError) {
    // Log the error but don't fail the request
    logger.error(cleanupError, "Error cleaning up credential sources");
  }
  return team;
}

/**
 * A team's Team Sync groups. Team managers, readers of identity providers
 * (the mappings are identity-provider configuration) and whoever may read
 * the team may read them.
 */
export async function listTeamExternalGroups(
  params: TeamCaller & { id: string },
) {
  const { userId, organizationId, id } = params;
  assertTeamSyncLicensed();
  // Verify the team exists and belongs to the user's organization
  const team = await TeamModel.findById(id, { includeMembers: false });
  if (!team || team.organizationId !== organizationId) {
    throw new ApiError(404, "Team not found");
  }
  if (
    !(await isOrgTeamManager(params)) &&
    !(await userHasPermission(
      userId,
      organizationId,
      "identityProvider",
      "read",
    )) &&
    !(await canReadTeam({
      isOrgTeamManager: false,
      userId,
      organizationId,
      teamId: id,
    }))
  ) {
    throw new ApiError(404, "Team not found");
  }
  return TeamModel.getExternalGroups(id);
}

export async function addTeamExternalGroup(
  params: TeamCaller & {
    id: string;
    body: z.infer<typeof AddTeamExternalGroupBodySchema>;
  },
) {
  const { userId, organizationId, id } = params;
  const { groupIdentifier, identityProviderId } = params.body;
  assertTeamSyncLicensed();
  const team = await findManageableTeam({
    ...params,
    action: "manage Team Sync for this team",
  });

  if (
    identityProviderId &&
    !(await TeamModel.isIdentityProviderInOrganization({
      identityProviderId,
      organizationId,
    }))
  ) {
    throw new ApiError(400, "Identity provider not found");
  }

  // Normalize group identifier to lowercase for case-insensitive matching
  const normalizedGroupIdentifier = groupIdentifier.toLowerCase();

  // Check if the mapping already exists for this provider
  const existingGroups = await TeamModel.getExternalGroups(id);
  if (
    existingGroups.some(
      (g) =>
        g.groupIdentifier.toLowerCase() === normalizedGroupIdentifier &&
        (g.identityProviderId ?? null) === (identityProviderId ?? null),
    )
  ) {
    throw new ApiError(409, "This group is already linked to this team");
  }

  // Everyone in a linked group joins the team at their next sign-in, so the
  // link delegates what the team carries exactly as adding a member does.
  await validateNewTeamMembership({ teamId: id, organizationId, userId });
  try {
    return {
      team,
      externalGroup: await TeamModel.addExternalGroup({
        teamId: id,
        groupIdentifier: normalizedGroupIdentifier,
        identityProviderId,
      }),
    };
  } catch (error) {
    // Another request linked the same group after the check above.
    if (
      isUniqueConstraintError(
        error,
        "team_external_group_team_provider_group_unique",
      )
    ) {
      throw new ApiError(409, "This group is already linked to this team");
    }
    throw error;
  }
}

/** Unlinks a Team Sync group, named by link id or by group identifier. */
export async function removeTeamExternalGroup(
  params: TeamCaller & {
    id: string;
    group: { groupId: string } | { groupIdentifier: string };
  },
) {
  const { id, group } = params;
  assertTeamSyncLicensed();
  const team = await findManageableTeam({
    ...params,
    action: "manage Team Sync for this team",
  });
  // Stored identifiers are lowercase-normalized on add; match that.
  const removed =
    "groupId" in group
      ? await TeamModel.removeExternalGroupById(id, group.groupId)
      : await TeamModel.removeExternalGroup(
          id,
          group.groupIdentifier.toLowerCase(),
        );
  if (!removed) {
    throw new ApiError(404, "Team Sync group link not found");
  }
  return team;
}

// === Internal helpers ===

function assertTeamSyncLicensed() {
  if (!enterpriseTier.isCoreActive()) {
    throw new ApiError(403, TEAM_SYNC_ENTERPRISE_MESSAGE);
  }
}

/**
 * The team, when it is in the caller's organization and the caller manages
 * it: a team manager, or someone with edit access to this team.
 */
async function findManageableTeam(
  params: TeamCaller & { id: string; action: string },
) {
  const team = await getTeamForOrg({
    teamId: params.id,
    organizationId: params.organizationId,
  });
  if (!team) {
    throw new ApiError(404, "Team not found");
  }
  const allowed = await canManageTeam({
    isOrgTeamManager: await isOrgTeamManager(params),
    userId: params.userId,
    organizationId: params.organizationId,
    teamId: params.id,
  });
  if (!allowed) {
    throw new ApiError(
      403,
      `You need edit access to this team to ${params.action}`,
    );
  }
  // Members and synced groups are part of a managed team.
  await assertNotManaged({
    organizationId: params.organizationId,
    kind: "team",
    ids: [params.id],
  });
  return team;
}

/**
 * The team, when it is in the caller's organization and the caller may read
 * it. Answers 404 otherwise, so a team the caller cannot read looks the same
 * as one that does not exist.
 */
async function findReadableTeam(
  params: TeamCaller & { teamId: string; includeMembers?: boolean },
) {
  const team = await getTeamForOrg({
    teamId: params.teamId,
    organizationId: params.organizationId,
    includeMembers: params.includeMembers,
  });
  if (!team) {
    throw new ApiError(404, "Team not found");
  }
  const canRead = await canReadTeam({
    isOrgTeamManager: await isOrgTeamManager(params),
    userId: params.userId,
    organizationId: params.organizationId,
    teamId: params.teamId,
  });
  if (!canRead) {
    throw new ApiError(404, "Team not found");
  }
  return team;
}

async function assertValidTeamParent(params: {
  teamId?: string;
  parentId: string | null;
  organizationId: string;
}) {
  const result = await validateTeamParent(params);
  if (result.ok) {
    return;
  }
  const messages = {
    parent_not_found: "Parent team not found",
    self_parent: "A team cannot be its own parent",
    cycle: "A team cannot be moved under one of its descendants",
  } as const;
  throw new ApiError(400, messages[result.reason]);
}
