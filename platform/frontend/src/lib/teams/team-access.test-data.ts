import type { useScopedCapabilities } from "@/lib/auth/auth.query";

/**
 * The result of a mocked `useScopedCapabilities` for a user who has edit
 * access ("Can edit") to exactly these teams.
 */
export function teamEditGrants(
  ...teamIds: string[]
): ReturnType<typeof useScopedCapabilities> {
  return {
    data: teamIds.flatMap((scope) => [
      { resource: "team", action: "read", scope },
      { resource: "team", action: "update", scope },
    ]),
    isPending: false,
  } as unknown as ReturnType<typeof useScopedCapabilities>;
}

/**
 * A mocked `useManagedTeams`, answered as the server answers it: the teams
 * given to the mocked `useMyTeams` that the mocked grants give `update` on.
 * Pass it to `mockImplementation`.
 */
export function managedTeamsOf(hooks: {
  useMyTeams: () => unknown;
  useScopedCapabilities: () => unknown;
}) {
  return () => {
    const mine = (hooks.useMyTeams() ?? {}) as { data?: { id: string }[] };
    const grants =
      (
        hooks.useScopedCapabilities() as
          | { data?: { resource: string; action: string; scope: string }[] }
          | undefined
      )?.data ?? [];
    return {
      ...mine,
      data: (mine.data ?? []).filter((team) =>
        grants.some(
          (grant) =>
            grant.resource === "team" &&
            grant.action === "update" &&
            (grant.scope === "*" || grant.scope === team.id),
        ),
      ),
    };
  };
}
