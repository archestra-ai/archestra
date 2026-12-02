import { calculatePaginationMeta } from "@archestra/shared";
import type { z } from "zod";
import { userHasPermission } from "@/auth/utils";
import { enterpriseTier } from "@/enterprise-tier";
import logger from "@/logging";
import { MemberModel, TeamLabelModel, TeamModel } from "@/models";
import type { NameClaim } from "@/models/_shared/name-claim";
import {
  validateInheritedTeamRoles,
  validateNewTeamMembership,
  validateTeamRoles,
} from "@/services/role-assignment";
import {
  canManageTeamMembers,
  canReadTeam,
  checkLastAdminInvariant,
  checkTeamName,
  cleanupCredentialSourcesAfterMemberRemoval,
  getTeamForOrg,
  resolveTeamNameUpdate,
  saveTeamWithCheckedName,
  TeamNameTakenError,
  teamNameTakenMessage,
  validateTeamParent,
} from "@/services/team-authorization";
import {
  type AddTeamExternalGroupBodySchema,
  ApiError,
  type CreateTeamBodySchema,
  type TeamMemberRole,
  type UpdateTeamBodySchema,
} from "@/types";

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
 * legitimately administer their own team still pass via the team-admin
 * branch inside canManageTeamMembers.
 */
const isOrgTeamManager = (caller: TeamCaller) =>
  userHasPermission(caller.userId, caller.organizationId, "team", "update");

/** Teams the caller may see: all of them for a team manager, else their own. */
export async function listTeams(
  params: TeamCaller & {
    limit: number;
    offset: number;
    name?: string;
    labels?: Record<string, string[]>;
    /** Only the caller's teams, even for a team manager. */
    mine?: boolean;
    includeRelations?: boolean;
    includeMembers?: boolean;
  },
) {
  const { userId, organizationId, mine, ...page } = params;
  const { limit, offset } = page;
  // Members (and anyone passing ?mine) only see teams they belong to.
  const result =
    !(await isOrgTeamManager(params)) || mine
      ? await TeamModel.getUserTeamsPaginated({ userId, ...page })
      : // Organization-level team managers see all teams in the organization
        await TeamModel.findByOrganizationPaginated({
          organizationId,
          ...page,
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
  const nameClaim = await assertTeamNameIsFree({ name, organizationId });
  await validateTeamRoles({ roles, organizationId, userId });
  await assertValidTeamParent({ parentId: parentId ?? null, organizationId });
  await validateInheritedTeamRoles({
    teamId: parentId,
    organizationId,
    userId,
  });
  if (
    parentId &&
    !(await isOrgTeamManager(params)) &&
    !(await TeamModel.isUserTeamAdmin(parentId, userId))
  ) {
    throw new ApiError(
      403,
      "You can only create a child under a team you can manage",
    );
  }
  return saveTeamWithCheckedName({
    name,
    organizationId,
    nameClaim,
    write: (nameClaim) =>
      TeamModel.create({
        name,
        description,
        organizationId,
        createdBy: userId,
        parentId,
        labels,
        roles,
        nameClaim,
      }),
  }).catch(rethrowTeamNameTaken);
}

/** A team the caller may read, with its labels and the caller's role in it. */
export async function getTeam(
  params: TeamCaller & { id: string; includeMembers?: boolean },
) {
  const team = await findReadableTeam({
    ...params,
    teamId: params.id,
    includeMembers: params.includeMembers ?? true,
  });
  const [labels, myRole] = await Promise.all([
    TeamLabelModel.getLabelsForTeam(params.id),
    TeamModel.getMemberRole(params.id, params.userId),
  ]);
  return { ...team, labels, ...(myRole && { myRole }) };
}

/** Team managers and the team's own admins may edit it; moving it is the former's. */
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
    !(await canManageTeamMembers({
      isOrgTeamManager: canUpdateTeams,
      userId,
      teamId: id,
    }))
  ) {
    throw new ApiError(403, "You are not authorized to update this team");
  }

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

  // The stored name, sent back or left out, stays as it is.
  const rename = await resolveTeamNameUpdate({
    name: body.name,
    team: existingTeam,
    organizationId,
  });
  if (rename.problem !== null) {
    throw new ApiError(rename.status, rename.problem);
  }
  await validateTeamRoles({ roles: body.roles, organizationId, userId });
  await validateInheritedTeamRoles({
    teamId: body.parentId,
    organizationId,
    userId,
  });
  const team = await saveTeamWithCheckedName({
    name: rename.name,
    organizationId,
    teamId: id,
    nameClaim: rename.nameClaim,
    write: (nameClaim) =>
      TeamModel.update(id, { ...body, name: rename.name, nameClaim }),
  }).catch(rethrowTeamNameTaken);

  if (!team) {
    throw new ApiError(404, "Team not found");
  }
  return team;
}

/** Deletes a team of the organization; needs team:delete. Returns it as it was. */
export async function deleteTeam(params: TeamCaller & { id: string }) {
  const { userId, organizationId, id } = params;
  // Verify the team exists and belongs to the user's organization
  const existingTeam = await TeamModel.findById(id, { includeMembers: false });
  if (!existingTeam || existingTeam.organizationId !== organizationId) {
    throw new ApiError(404, "Team not found");
  }
  if (!(await userHasPermission(userId, organizationId, "team", "delete"))) {
    throw new ApiError(403, "You are not authorized to delete this team");
  }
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
    role?: TeamMemberRole;
  },
) {
  const { userId, organizationId, id, member, role } = params;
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
  return { team, member: await TeamModel.addMember(id, memberUserId, role) };
}

export async function updateTeamMemberRole(
  params: TeamCaller & {
    id: string;
    memberUserId: string;
    role: TeamMemberRole;
  },
) {
  const { id, memberUserId, role } = params;
  const team = await findManageableTeam({
    ...params,
    action: "manage team member roles",
  });
  await assertNotRemovingLastTeamAdmin({
    teamId: id,
    userId: memberUserId,
    nextRole: role,
  });
  const member = await TeamModel.updateMemberRole({
    teamId: id,
    userId: memberUserId,
    role,
  });
  if (!member) {
    throw new ApiError(404, "Team member not found");
  }
  return { team, member };
}

export async function removeTeamMember(
  params: TeamCaller & { id: string; memberUserId: string },
) {
  const { organizationId, id, memberUserId } = params;
  const team = await findManageableTeam({
    ...params,
    action: "manage team members",
  });
  await assertNotRemovingLastTeamAdmin({
    teamId: id,
    userId: memberUserId,
    nextRole: null,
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
 * (the mappings are identity-provider configuration) and the team's members
 * may read them.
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
    !(await TeamModel.isUserInTeam(id, userId))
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
  const { organizationId, id } = params;
  const { groupIdentifier, identityProviderId, role } = params.body;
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

  return {
    team,
    externalGroup: await TeamModel.addExternalGroup({
      teamId: id,
      groupIdentifier: normalizedGroupIdentifier,
      identityProviderId,
      role,
    }),
  };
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
 * it: a team manager, or an admin of this team.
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
  const allowed = await canManageTeamMembers({
    isOrgTeamManager: await isOrgTeamManager(params),
    userId: params.userId,
    teamId: params.id,
  });
  if (!allowed) {
    throw new ApiError(403, `You must be a team admin to ${params.action}`);
  }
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

/** The name check of a team save. Returns what the save may claim. */
async function assertTeamNameIsFree(
  params: Parameters<typeof checkTeamName>[0],
): Promise<NameClaim> {
  const { conflict, nameClaim } = await checkTeamName(params);
  if (conflict) {
    throw new ApiError(409, teamNameTakenMessage(conflict.name));
  }
  return nameClaim;
}

/** A save that lost a race for its name gets the name check's own answer. */
function rethrowTeamNameTaken(error: unknown): never {
  if (error instanceof TeamNameTakenError) {
    throw new ApiError(409, error.message);
  }
  throw error;
}

async function assertNotRemovingLastTeamAdmin(params: {
  teamId: string;
  userId: string;
  nextRole: TeamMemberRole | null;
}) {
  const check = await checkLastAdminInvariant(params);
  if (check.ok) {
    return;
  }
  if (check.reason === "member_not_found") {
    throw new ApiError(404, "Team member not found");
  }
  throw new ApiError(400, "Cannot remove the last admin from a team");
}
