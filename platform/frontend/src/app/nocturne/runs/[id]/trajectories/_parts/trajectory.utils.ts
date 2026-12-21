import type {
  NocturneHostResult,
  NocturneTrajectorySummary,
  NocturneTrajectoryTurn,
} from "../../../../_parts/nocturne.query";

/**
 * A scope key as people read it: `repo:github.com/acme/app` is
 * "repo github.com/acme/app", `personal:<user id>` is "personal · <name>"
 * (the id when the name is not known). Any other key is shown as it is.
 */
export function scopeLabel(
  scopeKey: string,
  people: { userId: string; name: string }[],
): string {
  const [kind, ...rest] = scopeKey.split(":");
  const value = rest.join(":");
  if (!value) return scopeKey;
  switch (kind) {
    case "repo":
      return `repo ${value}`;
    case "personal":
      return `personal · ${people.find((p) => p.userId === value)?.name ?? value}`;
    default:
      return scopeKey;
  }
}

export type TrajectoryPick =
  | { kind: "picked"; trajectory: NocturneTrajectorySummary }
  | { kind: "unmatched"; scopeKey: string }
  | { kind: "empty" };

/**
 * The scope the URL picks; the first one when it picks none. A scope it
 * names that the run kept nothing for stays unmatched, so the page never
 * passes another scope's trace off as the one asked for.
 */
export function pickTrajectory(
  trajectories: NocturneTrajectorySummary[],
  scopeKey: string | null,
): TrajectoryPick {
  if (trajectories.length === 0) return { kind: "empty" };
  if (scopeKey === null) {
    return { kind: "picked", trajectory: trajectories[0] };
  }
  const trajectory = trajectories.find((item) => item.scopeKey === scopeKey);
  return trajectory
    ? { kind: "picked", trajectory }
    : { kind: "unmatched", scopeKey };
}

export type HostStatus = {
  status: "resolved" | "accepted" | "rejected" | "abstain" | "unknown";
  detail: string | null;
};

/**
 * What a host tool answered, at a glance: its status and the one field that
 * says most about it (where the target resolved to, the proposal made, or
 * why it was turned down).
 */
export function hostStatus(hostResult: NocturneHostResult): HostStatus {
  const { result } = hostResult;
  const field = (key: string) =>
    typeof result[key] === "string" ? (result[key] as string) : null;
  switch (result.status) {
    case "resolved":
      return { status: "resolved", detail: field("destination") };
    case "accepted":
      return { status: "accepted", detail: field("proposal_ref") };
    case "rejected":
      return { status: "rejected", detail: field("reason") };
    case "abstain":
      return { status: "abstain", detail: field("reason") };
    default:
      return { status: "unknown", detail: null };
  }
}

/**
 * The turns in the order they were kept, each marked when it repeats an
 * earlier turn's ordinal: a turn asked again after a restart.
 */
export function markRepeats(
  turns: NocturneTrajectoryTurn[],
): { turn: NocturneTrajectoryTurn; repeat: boolean }[] {
  const seen = new Set<number>();
  return turns.map((turn) => {
    const repeat = seen.has(turn.ordinal);
    seen.add(turn.ordinal);
    return { turn, repeat };
  });
}
