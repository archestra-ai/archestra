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
