export type TeamHierarchyNode = {
  id: string;
  name: string;
  parentId?: string | null;
  descendantTeams?: Array<{ id: string; name: string }>;
};

export function getTeamDescendantIds(
  teams: TeamHierarchyNode[],
  teamId: string,
): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const team of teams) {
    if (!team.parentId) continue;
    const children = childrenByParent.get(team.parentId) ?? [];
    children.push(team.id);
    childrenByParent.set(team.parentId, children);
  }

  const descendants: string[] = [];
  const visited = new Set([teamId]);
  const queue = [...(childrenByParent.get(teamId) ?? [])];
  for (const id of queue) {
    if (visited.has(id)) continue;
    visited.add(id);
    descendants.push(id);
    queue.push(...(childrenByParent.get(id) ?? []));
  }
  return descendants;
}

export function formatTeamPath(
  teams: TeamHierarchyNode[],
  teamId: string,
): string {
  const teamById = new Map(teams.map((team) => [team.id, team]));
  const path: string[] = [];
  const visited = new Set<string>();
  let current = teamById.get(teamId);
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    path.unshift(current.name);
    current = current.parentId ? teamById.get(current.parentId) : undefined;
  }
  return path.join(" / ");
}

/**
 * What deleting `deletedIds` does to the teams nested directly under them, as
 * a sentence for the delete confirmation, or null when none is left behind.
 * The server moves those sub-teams to the top level, so they stop inheriting
 * access through the deleted team; a sub-team deleted in the same action is
 * not counted.
 */
export function describeSubTeamsLeftBehind(params: {
  teams: TeamHierarchyNode[];
  deletedIds: string[];
}): string | null {
  const deleted = new Set(params.deletedIds);
  const leftBehind = params.teams.filter(
    (team) =>
      !!team.parentId && deleted.has(team.parentId) && !deleted.has(team.id),
  );
  if (leftBehind.length === 0) return null;
  const shown = leftBehind.slice(0, MAX_SUB_TEAMS_NAMED).map(shortTeamName);
  const more = leftBehind.length - shown.length;
  const names =
    more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
  if (leftBehind.length > 1)
    return `${leftBehind.length} sub-teams (${names}) become top-level teams and stop inheriting access through their parent.`;
  // "Its" and "it" need one team to point at; a selection of several has none.
  return params.deletedIds.length === 1
    ? `Its sub-team ${names} becomes a top-level team and stops inheriting access through it.`
    : `The sub-team ${names} becomes a top-level team and stops inheriting access through its parent.`;
}

// === Internal helpers

const MAX_SUB_TEAMS_NAMED = 3;
const MAX_TEAM_NAME_SHOWN = 40;

/** A name short enough to sit in a sentence, in quotes. */
function shortTeamName(team: TeamHierarchyNode): string {
  const name =
    team.name.length > MAX_TEAM_NAME_SHOWN
      ? `${team.name.slice(0, MAX_TEAM_NAME_SHOWN)}…`
      : team.name;
  return `"${name}"`;
}
