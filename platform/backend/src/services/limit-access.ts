import type { FastifyRequest } from "fastify";
import { userHasPermission } from "@/auth/utils";
import TeamModel from "@/models/team";
import { ApiError } from "@/types";

type LimitAction = "read" | "create" | "update" | "delete";

/** Who is acting on limits. */
export type LimitCaller = {
  userId: string;
  organizationId: string;
  /**
   * A signed-in session. Team admins without the llmLimit permission manage
   * their teams' limits only from one, never with an API key or token.
   */
  signedIn: boolean;
};

export const limitCallerFromRequest = (
  request: FastifyRequest,
): LimitCaller => ({
  userId: request.user.id,
  organizationId: request.organizationId,
  signedIn: request.authMethod === "session",
});

/**
 * Leads can read their own ceiling and manage descendant allocations.
 * Undefined means every limit in the organization; a list means only the
 * limits of those teams.
 */
export async function getLimitAccess(
  caller: LimitCaller,
  action: LimitAction,
): Promise<string[] | undefined> {
  if (
    await userHasPermission(
      caller.userId,
      caller.organizationId,
      "llmLimit",
      action,
    )
  )
    return undefined;
  if (!caller.signedIn)
    throw new ApiError(
      403,
      "Team limit management requires a signed-in team admin.",
    );
  const teamIds = await TeamModel.getAdministeredTeamIds(
    caller.userId,
    caller.organizationId,
    action !== "read",
  );
  if (!teamIds.length)
    throw new ApiError(
      403,
      "You can only manage limits for teams you administer.",
    );
  return teamIds;
}

export function assertLimitTarget(
  teamIds: string[] | undefined,
  limit: { entityType: string; entityId: string },
): void {
  if (
    teamIds &&
    (limit.entityType !== "team" || !teamIds.includes(limit.entityId))
  ) {
    throw new ApiError(404, "Limit not found");
  }
}
