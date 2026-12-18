import Link from "@/components/link";
import { Badge } from "@/components/ui/badge";
import { formatCompactNumber } from "@/lib/utils/format-compact-number";
import { cn } from "@/lib/utils/tailwind";
import type {
  DreamerScopeOutcome,
  DreamerTrajectorySummary,
} from "../../../../_parts/dreamer.query";
import { countLabel, trajectoriesHref } from "../../../../_parts/dreamer.utils";
import { scopeLabel } from "./trajectory.utils";

/** The run's scopes, one link each, the picked one highlighted. */
export function ScopeList({
  runId,
  trajectories,
  selectedId,
  people,
}: {
  runId: string;
  trajectories: DreamerTrajectorySummary[];
  selectedId: string | undefined;
  people: { userId: string; name: string }[];
}) {
  return (
    <nav className="flex flex-col gap-1" aria-label="Scopes">
      {trajectories.map((item) => (
        <Link
          key={item.id}
          href={trajectoriesHref(runId, item.scopeKey)}
          aria-current={item.id === selectedId ? "page" : undefined}
          className={cn(
            "flex flex-col gap-1 rounded-md border px-3 py-2 text-sm transition-colors hover:bg-muted",
            item.id === selectedId ? "border-primary bg-muted" : "bg-card",
          )}
        >
          <span className="truncate font-medium">
            {scopeLabel(item.scopeKey, people)}
          </span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span>{countLabel(item.turnCount, "turn", "turns")}</span>
            <span>{tokensLabel(item)}</span>
            <OutcomeBadge outcome={item.outcome} />
          </span>
        </Link>
      ))}
    </nav>
  );
}

/** Done, Failed with its reason, or Running while it has no outcome yet. */
export function OutcomeBadge({
  outcome,
}: {
  outcome: DreamerScopeOutcome | null;
}) {
  if (outcome === null) return <Badge variant="outline">Running</Badge>;
  switch (outcome.kind) {
    case "done":
      return <Badge variant="secondary">Done</Badge>;
    case "failed":
      return (
        <Badge variant="destructive" className="max-w-full truncate">
          Failed: {outcome.reason}
        </Badge>
      );
  }
}

/** "12K in · 800 out" */
export function tokensLabel(usage: {
  inputTokens: number;
  outputTokens: number;
}): string {
  return `${formatCompactNumber(usage.inputTokens)} in · ${formatCompactNumber(usage.outputTokens)} out`;
}
