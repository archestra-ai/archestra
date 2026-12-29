import { Badge } from "@/components/ui/badge";
import type { AgentBridgeRun } from "@/lib/agent-bridge.query";

const LABELS: Record<AgentBridgeRun["status"], string> = {
  launching: "Starting",
  working: "Working",
  idle: "Waiting for you",
  exited: "Finished",
  failed: "Failed",
  stopped: "Stopped",
};

export function RunStatusBadge({
  status,
}: {
  status: AgentBridgeRun["status"];
}) {
  const variant =
    status === "failed"
      ? "destructive"
      : status === "working" || status === "launching"
        ? "default"
        : status === "idle"
          ? "secondary"
          : "outline";
  return <Badge variant={variant}>{LABELS[status]}</Badge>;
}
