import {
  ADMIN_ROLE_NAME,
  checkNameOnSave,
  RESOURCE_NAME_RULES,
  resolveResourceNameUpdate,
} from "@archestra/shared";
import { hasAnyAgentTypeAdminPermission } from "@/auth/agent-type-permissions";
import { AgentToolModel, TeamModel } from "@/models";
import {
  type NameClaim,
  nameClaimAfterCheck,
} from "@/models/_shared/name-claim";
import type { Team } from "@/types";
import type { TeamMemberRole } from "@/types/team-role";
import {
  isResourceNameClaimViolation,
  saveWithNameCheck,
} from "@/utils/name-conflict";

/**
 * Shared team authorization + invariant logic, consumed by both the REST
 * `/api/teams` routes and the Archestra MCP team tools so the two interfaces
 * enforce identical rules.
 *
 * These functions are deliberately interface-agnostic: they take resolved
 * primitives and return booleans / typed results rather than throwing
 * `ApiError` or returning an MCP `CallToolResult`. Each caller maps a denial to
 * its own error shape (REST → `ApiError`, MCP → `errorResult`).
 *
 * In particular, "is this caller an org-level team manager?" is NOT resolved
 * here: the REST routes derive it from `hasPermission(headers)` (which honors
 * API-key / service-account scoping), while the MCP tools derive it from
 * `userHasPermission(userId, organizationId, …)`. Callers pass the resolved
 * `isOrgTeamManager` flag in.
 */

/**
 * Fetch a team scoped to an organization. Returns null when the team does not
 * exist or belongs to a different org, so callers can never read or mutate
 * teams outside the caller's organization.
 */
export async function getTeamForOrg(params: {
  teamId: string;
  organizationId: string;
  /** True when the caller needs the member list (default false). */
  includeMembers?: boolean;
}): Promise<Team | null> {
  const team = await TeamModel.findById(params.teamId, {
    includeMembers: params.includeMembers ?? false,
  });
  if (!team || team.organizationId !== params.organizationId) {
    return null;
  }
  return team;
}

type TeamParentValidationResult =
  | { ok: true }
  | {
      ok: false;
      reason: "parent_not_found" | "self_parent" | "cycle";
    };

/**
 * Validate a hierarchy change without mutating it. The parent must live in the
 * same organization, and the resulting graph must remain acyclic.
 */
export async function validateTeamParent(params: {
  teamId?: string;
  parentId: string | null;
  organizationId: string;
}): Promise<TeamParentValidationResult> {
  if (params.parentId === null) {
    return { ok: true };
  }
  if (params.parentId === params.teamId) {
    return { ok: false, reason: "self_parent" };
  }

  const hierarchy = await TeamModel.getHierarchyForOrganization(
    params.organizationId,
  );
  const parentById = new Map(hierarchy.map((team) => [team.id, team.parentId]));
  if (!parentById.has(params.parentId)) {
    return { ok: false, reason: "parent_not_found" };
  }
  if (!params.teamId) {
    return { ok: true };
  }

  let currentId: string | null = params.parentId;
  const visited = new Set<string>();
  while (currentId !== null) {
    if (currentId === params.teamId || visited.has(currentId)) {
      return { ok: false, reason: "cycle" };
    }
    visited.add(currentId);
    currentId = parentById.get(currentId) ?? null;
  }
  return { ok: true };
}

/**
 * The team that already holds `name` (null when the name is free), and what a
 * save of that name may claim. Every picker lists teams by bare name, so a
 * name is unique across the whole organization, not per parent; case and
 * spacing do not tell two names apart. A team saved before this rule keeps its
 * name until it is renamed.
 */
export async function checkTeamName(params: {
  name: string;
  organizationId: string;
  /** The team being edited. */
  teamId?: string;
}): Promise<{
  conflict: { id: string; name: string } | null;
  nameClaim: NameClaim;
}> {
  const check = checkNameOnSave({
    rows: await TeamModel.listNamesForOrganization(params.organizationId),
    name: params.name,
    editingId: params.teamId,
  });
  return {
    conflict: check.conflict ?? null,
    nameClaim: nameClaimAfterCheck(check),
  };
}

/**
 * Write a team whose name passed {@link checkTeamName}. Two saves of one name
 * can both pass the check; the database then refuses the second, the check
 * runs again and the loser gets {@link TeamNameTakenError}.
 */
export function saveTeamWithCheckedName<T>(params: {
  /** The name being saved; undefined when the save leaves the name alone. */
  name: string | undefined;
  organizationId: string;
  /** The team being edited. */
  teamId?: string;
  /** What the check returned for `name`. */
  nameClaim: NameClaim | undefined;
  write: (nameClaim: NameClaim | undefined) => Promise<T>;
}): Promise<T> {
  const { name, organizationId, teamId } = params;
  return saveWithNameCheck({
    checked: params.nameClaim,
    recheck: async () => {
      if (name === undefined) return undefined;
      const { conflict, nameClaim } = await checkTeamName({
        name,
        organizationId,
        teamId,
      });
      if (conflict) throw new TeamNameTakenError(conflict.name);
      return nameClaim;
    },
    write: params.write,
    isNameViolation: isTeamNameViolation,
    taken: () => new TeamNameTakenError(name ?? ""),
  });
}

/** A save lost a race for its team name. `teamName` is the name as stored. */
export class TeamNameTakenError extends Error {
  constructor(readonly teamName: string) {
    super(teamNameTakenMessage(teamName));
    this.name = "TeamNameTakenError";
  }
}

/**
 * The name a team update stores: undefined keeps the stored one. A request
 * that leaves the name out or sends it back unchanged is not held against
 * the name rule, so a team saved before the rule (a blank name, a duplicate)
 * can still have its other fields saved. A new name is: `problem` is the
 * sentence for one the rule refuses (400) or another team holds (409).
 */
export async function resolveTeamNameUpdate(params: {
  name: string | undefined;
  team: { id: string; name: string };
  organizationId: string;
}): Promise<
  | { name: string | undefined; problem: null; nameClaim?: NameClaim }
  | { problem: string; status: 400 | 409 }
> {
  const resolved = resolveResourceNameUpdate({
    rule: RESOURCE_NAME_RULES.team,
    name: params.name,
    storedName: params.team.name,
  });
  if (resolved.problem !== null) return { ...resolved, status: 400 };
  if (resolved.name === undefined) return resolved;
  const { conflict, nameClaim } = await checkTeamName({
    name: resolved.name,
    organizationId: params.organizationId,
    teamId: params.team.id,
  });
  return conflict
    ? { problem: teamNameTakenMessage(conflict.name), status: 409 }
    : { ...resolved, nameClaim };
}

/** The sentence both the REST routes and the team tools answer with. */
export function teamNameTakenMessage(name: string): string {
  return `A team named "${name}" already exists`;
}

/**
 * Whether the caller may manage a team's membership: an org-level team manager
 * may manage any team; otherwise the caller must be an admin of that specific
 * team.
 */
export async function canManageTeamMembers(params: {
  isOrgTeamManager: boolean;
  userId: string;
  teamId: string;
}): Promise<boolean> {
  if (params.isOrgTeamManager) {
    return true;
  }
  return TeamModel.isUserTeamAdmin(params.teamId, params.userId);
}

/**
 * Whether the caller may read a team: an org-level team manager sees every
 * team; otherwise the caller must be a member of the team.
 */
export async function canReadTeam(params: {
  isOrgTeamManager: boolean;
  userId: string;
  teamId: string;
}): Promise<boolean> {
  if (params.isOrgTeamManager) {
    return true;
  }
  return TeamModel.isUserInTeam(params.teamId, params.userId);
}

type LastAdminCheck =
  | { ok: true }
  | { ok: false; reason: "member_not_found" | "last_admin" };

/**
 * Enforce that a role change or removal does not strip a team of its final
 * admin. `nextRole` is the role the member would end up with (`null` when the
 * member is being removed entirely).
 */
export async function checkLastAdminInvariant(params: {
  teamId: string;
  userId: string;
  nextRole: TeamMemberRole | null;
}): Promise<LastAdminCheck> {
  const role = await TeamModel.getMemberRole(params.teamId, params.userId);

  if (!role) {
    return { ok: false, reason: "member_not_found" };
  }

  // Only a demotion/removal of a current admin can reduce the admin count.
  if (role !== ADMIN_ROLE_NAME || params.nextRole === ADMIN_ROLE_NAME) {
    return { ok: true };
  }

  const adminCount = await TeamModel.countAdmins(params.teamId);
  if (adminCount <= 1) {
    return { ok: false, reason: "last_admin" };
  }

  return { ok: true };
}

/**
 * After removing a user from a team, drop the personal-credential (static MCP
 * server) assignments they can no longer reach through any team. Returns the
 * number of assignments cleaned. Callers decide whether to treat a failure as
 * fatal (both current callers run this best-effort).
 */
export async function cleanupCredentialSourcesAfterMemberRemoval(params: {
  removedUserId: string;
  teamId: string;
  organizationId: string;
}): Promise<number> {
  const removedUserIsAgentAdmin = await hasAnyAgentTypeAdminPermission({
    userId: params.removedUserId,
    organizationId: params.organizationId,
  });

  // Membership in a child grants access to resources assigned to every
  // ancestor. Once that direct membership is removed, credential pins must be
  // revalidated for the removed team and each ancestor whose resources may no
  // longer be reachable.
  const hierarchy = await TeamModel.getHierarchyForOrganization(
    params.organizationId,
  );
  const parentById = new Map(hierarchy.map((team) => [team.id, team.parentId]));
  const affectedTeamIds: string[] = [];
  const visited = new Set<string>();
  let currentTeamId: string | null = params.teamId;

  while (currentTeamId !== null && !visited.has(currentTeamId)) {
    visited.add(currentTeamId);
    affectedTeamIds.push(currentTeamId);
    currentTeamId = parentById.get(currentTeamId) ?? null;
  }

  let cleanedCount = 0;
  for (const teamId of affectedTeamIds) {
    cleanedCount += await AgentToolModel.cleanupInvalidCredentialSourcesForUser(
      {
        userId: params.removedUserId,
        teamId,
        organizationId: params.organizationId,
        isAgentAdmin: removedUserIsAgentAdmin,
      },
    );
  }
  return cleanedCount;
}

// === Internal helpers

const isTeamNameViolation = isResourceNameClaimViolation;
