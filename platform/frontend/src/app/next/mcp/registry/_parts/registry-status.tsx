"use client";

import { BellOff } from "lucide-react";
import {
  type DeploymentState,
  type DeploymentStatusSummary,
  getDeploymentStatusChipLabel,
} from "@/app/mcp/registry/_parts/deployment-status";
import type { DesktopMcpInstallState } from "@/app/mcp/registry/_parts/desktop-mcp-install";
import { Chip } from "@/components/kit/chip";
import { DESKTOP_MCP_COPY } from "@/lib/mcp/desktop-mcp";
import {
  getMcpServerIssueKindMeta,
  type McpServerIssue,
  statusIssueOf,
} from "@/lib/mcp/mcp-server-issues";

type ChipTone =
  | "neutral"
  | "muted"
  | "destructive"
  | "success"
  | "warning"
  | "info";

const DEPLOYMENT_TONE: Record<DeploymentState, ChipTone> = {
  running: "success",
  pending: "warning",
  failed: "destructive",
  degraded: "warning",
  hibernated: "neutral",
  waking: "info",
};

/**
 * A registry row's status in one chip, the same order of questions the old
 * list asked: the viewer's desktop device, an install running now, built-in,
 * the viewer's own issue (muted issues shown muted), a reinstall it waits
 * for, then whether it is installed for the viewer and, for a server in a pod,
 * how its pods are.
 * Nothing when it isn't installed for the viewer: the row offers Install.
 */
export function RegistryStatus({
  serverType,
  installed,
  installing,
  desktopState,
  issues,
  needsReinstall = false,
  deployment,
}: {
  serverType: string;
  /** Installed for the viewer. */
  installed: boolean;
  installing: boolean;
  desktopState: DesktopMcpInstallState | null;
  issues: McpServerIssue[] | undefined;
  /** It waits for the viewer to reinstall it. */
  needsReinstall?: boolean;
  deployment: DeploymentStatusSummary | null;
}) {
  if (desktopState === "waiting") {
    return (
      <Chip dot tone="warning">
        {DESKTOP_MCP_COPY.waiting}
      </Chip>
    );
  }
  if (desktopState === "no-device") {
    return (
      <Chip dot tone="warning">
        {DESKTOP_MCP_COPY.noDevice}
      </Chip>
    );
  }
  if (installing) {
    return (
      <Chip dot tone="info">
        {desktopState ? "Adding…" : "Installing…"}
      </Chip>
    );
  }
  if (serverType === "builtin") return <Chip>Built-in</Chip>;
  const issue = statusIssueOf(issues);
  if (issue) {
    const label =
      issue.kind === "needs-reauth" && issue.onViewerConnection === false
        ? "Someone else's sign-in expired"
        : getMcpServerIssueKindMeta(issue.kind).label;
    return issue.muted ? (
      <Chip tone="muted" icon={<BellOff aria-hidden />}>
        {label}
      </Chip>
    ) : (
      <Chip
        dot
        tone={issue.kind === "needs-reauth" ? "warning" : "destructive"}
      >
        {label}
      </Chip>
    );
  }
  if (needsReinstall) {
    return (
      <Chip dot tone="warning">
        Needs reinstall
      </Chip>
    );
  }
  if (!installed || (desktopState && desktopState !== "installed")) {
    return null;
  }
  if (deployment) {
    return (
      <Chip dot tone={DEPLOYMENT_TONE[deployment.overallState]}>
        {getDeploymentStatusChipLabel({
          summary: deployment,
          format: "ratio-with-state",
        })}
      </Chip>
    );
  }
  return (
    <Chip tone="muted">
      {desktopState ? DESKTOP_MCP_COPY.added : "Installed"}
    </Chip>
  );
}
