import { useMemo } from "react";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useTeamAccess } from "@/lib/teams/team-access";
import { useTeams } from "@/lib/teams/team.query";

/**
 * Team admins open their teams' limits and their teams' costs, never the
 * organization's: the backend scopes both to the teams they administer.
 */
export function useTeamLimitAccess() {
  const session = useSession();
  const read = useHasPermissions({ llmLimit: ["read"] });
  const create = useHasPermissions({ llmLimit: ["create"] });
  const update = useHasPermissions({ llmLimit: ["update"] });
  const remove = useHasPermissions({ llmLimit: ["delete"] });
  const { holds: holdsOnTeam } = useTeamAccess();
  // Every team the user can see, not only the ones they belong to: edit
  // access to a team makes them its admin whether or not they are in it.
  const readableTeams = useTeams({
    enabled: !!session?.data?.user,
    includeMembers: false,
  });
  const globalCreate = !!create?.data;
  const globalUpdate = !!update?.data;
  const globalDelete = !!remove?.data;
  return useMemo(() => {
    const roots = (readableTeams?.data ?? []).filter((team) =>
      holdsOnTeam(team.id, "update"),
    );
    const descendants = roots.flatMap((team) =>
      (team.descendantTeams ?? []).map((child) => ({
        ...child,
        description: null,
      })),
    );
    const teams = [
      ...new Map(
        [...roots, ...descendants].map((team) => [team.id, team]),
      ).values(),
    ];
    const descendantIds = new Set(descendants.map((team) => team.id));
    const managedTeams = teams.filter((team) => descendantIds.has(team.id));
    const isTeamAdmin = roots.length > 0;
    const canRead = read?.data || isTeamAdmin;
    const administers = (target: { entityType: string; entityId: string }) =>
      target.entityType === "team" &&
      managedTeams.some((team) => team.id === target.entityId);
    return {
      teams,
      managedTeams,
      isTeamAdmin,
      canRead,
      globalCreate,
      globalRead: !!read?.data,
      isPending: read?.isPending || (!read?.data && readableTeams?.isPending),
      /** Whether {@link isTeamAdmin} is still unknown. */
      isTeamAdminPending: !!readableTeams?.isPending,
      allows(action: "create" | "update" | "delete", target?: LimitTarget) {
        const global = {
          create: globalCreate,
          update: globalUpdate,
          delete: globalDelete,
        }[action];
        if (global) return true;
        if (!target) return managedTeams.length > 0;
        return administers(target);
      },
      /** A lead can see their own ceiling, but cannot raise or reset it. */
      isLocked(target: LimitTarget) {
        return !globalUpdate && !administers(target);
      },
    };
  }, [
    holdsOnTeam,
    readableTeams?.data,
    readableTeams?.isPending,
    read?.data,
    read?.isPending,
    globalCreate,
    globalUpdate,
    globalDelete,
  ]);
}

type LimitTarget = {
  entityType: string;
  entityId: string;
  teamManaged?: boolean;
};
