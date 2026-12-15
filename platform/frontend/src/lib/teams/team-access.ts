import { useCallback } from "react";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { holdsItemGrant } from "@/lib/auth/auth.utils";

type TeamAction = "read" | "update" | "delete" | "manage-permissions";

/**
 * What the current user may do to each team.
 *
 * Membership says what a person reaches through a team. Who may edit or
 * delete the team itself is a permission on it: a grant on that team, a grant
 * on every team, or the organization-wide `team:update` / `team:delete` role
 * action.
 */
export function useTeamAccess() {
  const capabilities = useScopedCapabilities();
  const grants = capabilities?.data;
  const canUpdateTeams = !!useHasPermissions({ team: ["update"] })?.data;
  const canDeleteTeams = !!useHasPermissions({ team: ["delete"] })?.data;

  /** Whether a permission grant gives the user `action` on this team. */
  const holds = useCallback(
    (teamId: string, action: TeamAction) =>
      holdsItemGrant({ grants, resource: "team", action, id: teamId }),
    [grants],
  );
  /** Edit the team's details, members and synced groups. */
  const canManage = useCallback(
    (teamId: string) => canUpdateTeams || holds(teamId, "update"),
    [canUpdateTeams, holds],
  );
  const canDelete = useCallback(
    (teamId: string) => canDeleteTeams || holds(teamId, "delete"),
    [canDeleteTeams, holds],
  );
  /** See who has access to the team, and change it with manage-permissions. */
  const canViewPermissions = useCallback(
    (teamId: string) =>
      holds(teamId, "read") || holds(teamId, "manage-permissions"),
    [holds],
  );

  return {
    isPending: !!capabilities?.isPending,
    /** Manages every team of the organization. */
    canUpdateTeams,
    holds,
    canManage,
    canDelete,
    canViewPermissions,
  };
}
