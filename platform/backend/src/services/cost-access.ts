import type { FastifyRequest } from "fastify";
import { hasPermission } from "@/auth";
import { personUserId } from "@/auth/service-account-user-id";
import { userHasPermission } from "@/auth/utils";
import TeamModel from "@/models/team";
import { ApiError } from "@/types";

export type CostAccess = { teamIds: string[] | undefined; teamAdmin: boolean };

/**
 * The teams whose costs the caller may read: `teamIds` is undefined for the
 * whole organization. `usage:read` opens everything; without it, a signed-in
 * team admin reads the teams they administer and their sub-teams — the same
 * teams whose limits they can read — and `teamAdmin` is true.
 *
 * `teamId` narrows the result to one team, which must be among them.
 */
export async function getCostAccess(
  request: FastifyRequest,
  teamId?: string,
): Promise<CostAccess> {
  const result = await hasPermission(
    { usage: ["read"] },
    request.headers,
    request.serviceAccount,
    {
      userId: request.user.id,
      organizationId: request.organizationId,
    },
  );
  return resolveCostAccess({
    userId: request.user.id,
    organizationId: request.organizationId,
    canReadUsage: result.success,
    signedIn: request.authMethod === "session",
    teamId,
  });
}

/**
 * {@link getCostAccess} for a caller known only by their ids, as a built-in
 * tool knows them. A tool call acts for the person behind it, so a person
 * counts as signed in; a service account administers no team.
 */
export async function getCostAccessForUser(params: {
  userId: string;
  organizationId: string;
  teamId?: string;
}): Promise<CostAccess> {
  const { userId, organizationId, teamId } = params;
  return resolveCostAccess({
    userId,
    organizationId,
    canReadUsage: await userHasPermission(
      userId,
      organizationId,
      "usage",
      "read",
    ),
    signedIn: personUserId(userId) !== null,
    teamId,
  });
}

// ===== Internal =====

async function resolveCostAccess(params: {
  userId: string;
  organizationId: string;
  canReadUsage: boolean;
  signedIn: boolean;
  teamId?: string;
}): Promise<CostAccess> {
  const { userId, organizationId, teamId } = params;
  if (params.canReadUsage)
    return { teamIds: teamId ? [teamId] : undefined, teamAdmin: false };
  if (!params.signedIn)
    throw new ApiError(
      403,
      "Team cost reporting requires a signed-in team admin.",
    );
  const teamIds = await TeamModel.getAdministeredTeamIds(
    userId,
    organizationId,
  );
  if (!teamIds.length || (teamId && !teamIds.includes(teamId)))
    throw new ApiError(
      403,
      "You can only view costs for teams you administer.",
    );
  return { teamIds: teamId ? [teamId] : teamIds, teamAdmin: true };
}
