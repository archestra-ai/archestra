export const TEAMS_HREF = "/next/settings/teams";

export type TeamTab = "members" | "team-sync";

/** A team's page, on one of its tabs. */
export function teamHref(id: string, tab?: TeamTab) {
  return `${TEAMS_HREF}/${encodeURIComponent(id)}${tab ? `?tab=${tab}` : ""}`;
}
