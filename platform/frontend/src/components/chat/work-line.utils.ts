export type WorkCallState =
  | "running"
  | "completed"
  | "approval-requested"
  | "error"
  | "blocked"
  | "denied"
  | "cancelled";

type WorkSummary = {
  title: string;
  tone: "muted" | "warning";
  statuses: { label: string; tone: "muted" | "warning" | "destructive" }[];
};

/** The words on a work line: what the agent did here, and what went wrong. */
export function summarizeWork({
  calls,
  skillCount = 0,
  hookCount,
  hasThinking,
  isLive,
  endedEarly,
  seconds,
}: {
  calls: readonly WorkCallState[];
  /** How many of the calls loaded a skill: those are named, not counted. */
  skillCount?: number;
  hookCount: number;
  hasThinking: boolean;
  /** More work can still join the line, or one of its calls still runs. */
  isLive: boolean;
  /** The turn is over and nothing came after this work. */
  endedEarly: boolean;
  /** Undefined when nobody watched the work from its start. */
  seconds: number | undefined;
}): WorkSummary {
  const count = (state: WorkCallState) =>
    calls.filter((call) => call === state).length;
  const declined = count("denied");
  const wasStopped = endedEarly && calls.at(-1) === "cancelled";
  const allDeclined = calls.length > 0 && declined === calls.length;

  const statuses: WorkSummary["statuses"] = [];
  const addStatus = (
    amount: number,
    word: string,
    tone: WorkSummary["statuses"][number]["tone"],
  ) => {
    if (amount > 0) statuses.push({ label: `${amount} ${word}`, tone });
  };
  addStatus(count("error"), "failed", "destructive");
  addStatus(count("blocked"), "blocked", "warning");
  if (!allDeclined) addStatus(declined, "declined", "muted");
  if (!wasStopped) addStatus(count("cancelled"), "cancelled", "muted");

  const title = (() => {
    if (count("approval-requested") > 0) return "Waiting for your approval";
    if (calls.length === 0) {
      if (hookCount > 0 && !hasThinking)
        return `Ran ${plural(hookCount, "hook")}`;
      return thinkingTitle({ isLive, seconds });
    }
    const toolCount = calls.length - skillCount;
    if (toolCount === 0) {
      const skills = skillCount === 1 ? "skill" : `${skillCount} skills`;
      return `${isLive ? "Loading" : "Loaded"} ${skills}`;
    }
    const made = plural(toolCount, "tool call");
    if (isLive) return `Working, ${made} so far`;
    if (wasStopped) return `Stopped after ${made}`;
    if (allDeclined) return `${made} declined`;
    return seconds === undefined
      ? `Made ${made}`
      : `Made ${made} in ${formatDuration(seconds)}`;
  })();

  return {
    title,
    tone: count("approval-requested") > 0 ? "warning" : "muted",
    statuses,
  };
}

export function thinkingTitle({
  isLive,
  seconds,
}: {
  isLive: boolean;
  seconds: number | undefined;
}): string {
  if (isLive) return "Thinking";
  return `Thought for ${seconds === undefined ? "a few seconds" : formatDuration(seconds)}`;
}

export function formatDuration(seconds: number): string {
  return seconds < 60
    ? plural(seconds, "second")
    : plural(Math.round(seconds / 60), "minute");
}

// === Internal helpers ===

function plural(amount: number, noun: string): string {
  return `${amount} ${noun}${amount === 1 ? "" : "s"}`;
}
