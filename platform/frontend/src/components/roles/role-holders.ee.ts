// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import type { archestraApiTypes } from "@archestra/shared";

type RoleUsage = NonNullable<
  archestraApiTypes.GetRoleResponses["200"]["usage"]
>;

/**
 * Who holds a role, as a list of counts: `["2 users", "1 pending invitation",
 * "1 team"]`. Empty when nobody holds it, which is also when the role can be
 * deleted.
 */
export function describeRoleHolders(usage: RoleUsage): string[] {
  return HOLDER_KINDS.filter(({ key }) => usage[key] > 0).map(
    ({ key, one, many }) => `${usage[key]} ${usage[key] === 1 ? one : many}`,
  );
}

/** The counts as one phrase: "2 users, 1 team and 1 service account". */
export function joinRoleHolders(holders: string[]): string {
  if (holders.length <= 1) return holders.join("");
  return `${holders.slice(0, -1).join(", ")} and ${holders[holders.length - 1]}`;
}

/**
 * What to do before a held role can be deleted. A user, a team or a service
 * account can be given another role; an invitation cannot, it is cancelled.
 */
export function describeHowToFreeRole(usage: RoleUsage): string {
  const invitation =
    usage.invitations === 1 ? "the invitation" : "the invitations";
  const reassignable = usage.users + usage.teams + usage.serviceAccounts > 0;
  if (usage.invitations === 0) {
    return "Give them another role first, then delete this one.";
  }
  if (!reassignable) {
    return `Cancel ${invitation} first, then delete this role.`;
  }
  return `Give its holders another role and cancel ${invitation} first, then delete this one.`;
}

const HOLDER_KINDS: { key: keyof RoleUsage; one: string; many: string }[] = [
  { key: "users", one: "user", many: "users" },
  {
    key: "invitations",
    one: "pending invitation",
    many: "pending invitations",
  },
  { key: "teams", one: "team", many: "teams" },
  { key: "serviceAccounts", one: "service account", many: "service accounts" },
];
