import type { ResourcePermissionAction } from "@archestra/shared";
import { hasAnyAgentTypeAdminPermission } from "@/auth/agent-type-permissions";
import { AgentToolModel, TeamModel } from "@/models";
import { ResourcePermissions } from "@/services/resource-permissions";
import type { Team } from "@/types";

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
 * Who may read, change or delete one team is a permission grant on it
 * (`holdsTeamGrant`), on top of the organization-wide role actions.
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
 * Whether the caller holds `action` on a team through a permission grant: one
 * on the team itself, or one on every team. `ownOnly` counts the first kind
 * alone, for a check that asks who was put in charge of this team.
 */
export async function holdsTeamGrant(params: {
  userId: string;
  organizationId: string;
  teamId: string;
  action: ResourcePermissionAction;
  ownOnly?: boolean;
}): Promise<boolean> {
  const grants = await ResourcePermissions.resolve({
    userId: params.userId,
    organizationId: params.organizationId,
    resource: "team",
    scope: params.teamId,
  });
  return grants.some(
    (grant) =>
      grant.action === params.action &&
      (grant.scope === params.teamId ||
        (!params.ownOnly && grant.scope === "*")),
  );
}

/**
 * Whether the caller may change a team — its details, its members and its
 * synced groups: an org-level team manager may change any team; otherwise the
 * caller must hold `update` on that team.
 */
export async function canManageTeam(params: {
  isOrgTeamManager: boolean;
  userId: string;
  organizationId: string;
  teamId: string;
}): Promise<boolean> {
  if (params.isOrgTeamManager) {
    return true;
  }
  return holdsTeamGrant({ ...params, action: "update" });
}

/**
 * Whether the caller may read a team: an org-level team manager sees every
 * team; otherwise the caller must be a member of the team or hold `read` on
 * it.
 */
export async function canReadTeam(params: {
  isOrgTeamManager: boolean;
  userId: string;
  organizationId: string;
  teamId: string;
}): Promise<boolean> {
  if (params.isOrgTeamManager) {
    return true;
  }
  if (await TeamModel.isUserInTeam(params.teamId, params.userId)) {
    return true;
  }
  return holdsTeamGrant({ ...params, action: "read" });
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
