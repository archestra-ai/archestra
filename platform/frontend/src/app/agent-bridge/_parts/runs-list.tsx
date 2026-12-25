"use client";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useAgentBridgeRuns } from "@/lib/agent-bridge.query";
import { cn } from "@/lib/utils/tailwind";
import { RunStatusBadge } from "./run-status-badge";

/** The person's runs, newest first. Runs are forgotten when the deployment restarts. */
export function RunsList({
  selectedRunId,
  onSelect,
}: {
  selectedRunId: string | null;
  onSelect: (runId: string) => void;
}) {
  const { data: runs = [] } = useAgentBridgeRuns();
  if (runs.length === 0) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Runs</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-1">
        {runs.map((run) => (
          <UnstyledButton
            key={run.id}
            onClick={() => onSelect(run.id)}
            className={cn(
              "flex items-center justify-between gap-3 rounded-md px-2 py-1.5 text-left hover:bg-accent",
              run.id === selectedRunId && "bg-accent",
            )}
          >
            <span className="min-w-0">
              <span className="block truncate text-sm">
                {run.harness} in {run.workspace}
              </span>
              <span className="block text-xs text-muted-foreground">
                {new Date(run.createdAt).toLocaleTimeString()}
              </span>
            </span>
            <RunStatusBadge status={run.status} />
          </UnstyledButton>
        ))}
      </CardContent>
    </Card>
  );
}
