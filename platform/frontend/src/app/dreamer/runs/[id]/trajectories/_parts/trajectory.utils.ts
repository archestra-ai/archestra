import type {
  DreamerHostResult,
  DreamerTrajectorySummary,
  DreamerTrajectoryTurn,
} from "../../../../_parts/dreamer.query";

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

/** The scope the URL picks; the first one when it picks none or a gone one. */
export function pickTrajectory(
  trajectories: DreamerTrajectorySummary[],
  scopeKey: string | null,
): DreamerTrajectorySummary | undefined {
  return (
    trajectories.find((item) => item.scopeKey === scopeKey) ?? trajectories[0]
  );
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
export function hostStatus(hostResult: DreamerHostResult): HostStatus {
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
  turns: DreamerTrajectoryTurn[],
): { turn: DreamerTrajectoryTurn; repeat: boolean }[] {
  const seen = new Set<number>();
  return turns.map((turn) => {
    const repeat = seen.has(turn.ordinal);
    seen.add(turn.ordinal);
    return { turn, repeat };
  });
}

/** Text that is JSON, indented to read; any other text as it is. */
export function readableText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return text;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return text;
  }
}
