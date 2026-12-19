"use client";

import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { RunStateIcon } from "@/components/chat/run-state-icon";
import { LogConsole } from "@/components/log-console";
import { StandardDialog } from "@/components/standard-dialog";
import { Badge } from "@/components/ui/badge";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import {
  GLYPH_CLASS,
  type RunStatusInput,
  runStatusMarks,
} from "@/lib/agent-run-status-marks";
import { cn } from "@/lib/utils/tailwind";

export function AgentRunState({
  compact = false,
  iconOnly = false,
  detailsInteractive = true,
  statusReason,
  ...run
}: RunStatusInput & {
  compact?: boolean;
  iconOnly?: boolean;
  detailsInteractive?: boolean;
  statusReason?: string | null;
}) {
  const marks = runStatusMarks(run);
  const [detailsOpen, setDetailsOpen] = useState(false);

  if (iconOnly) return <RunStateIcon {...run} className="size-4" />;

  const pill = (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 font-medium text-muted-foreground",
        compact ? "text-[11px]" : "text-xs",
      )}
    >
      <span
        className={cn("size-1.5 rounded-full", GLYPH_CLASS[marks.glyph].dot)}
      />
      <span>{marks.label}</span>
      {marks.suffix && (
        <span className="font-normal text-muted-foreground/70">
          · {marks.suffix}
        </span>
      )}
    </span>
  );

  if (!marks.chip) return pill;

  // One chip, not a label beside a chip: "Waiting for input" already says
  // the run is running, and "Failed" that it ended. Screen readers still
  // hear the plain state first.
  const chipClassName = cn(
    "h-5 gap-1 rounded-md px-1.5 text-[10px]",
    CHIP_CLASS[marks.chip.tone],
  );
  const chipLabel = marks.chip.label;
  const chipDot = (
    <span
      aria-hidden
      className={cn("size-1.5 rounded-full", CHIP_DOT_CLASS[marks.chip.tone])}
    />
  );
  const plainState = <span className="sr-only">{marks.label}</span>;

  if (marks.chip.tone !== "failed" || !statusReason || !detailsInteractive) {
    return (
      <span className="inline-flex shrink-0 items-center">
        {plainState}
        <Badge variant="outline" className={chipClassName}>
          {chipDot}
          {chipLabel}
        </Badge>
      </span>
    );
  }

  return (
    <span className="inline-flex shrink-0 items-center">
      {plainState}
      <Badge
        asChild
        variant="outline"
        className={cn(
          chipClassName,
          "cursor-pointer hover:border-destructive/30 hover:bg-destructive/10",
        )}
      >
        <UnstyledButton
          type="button"
          aria-label={`View ${chipLabel.toLowerCase()} details`}
          onClick={() => setDetailsOpen(true)}
        >
          {chipDot}
          <span>{chipLabel}</span>
          <span aria-hidden className="h-2.5 w-px bg-border" />
          <span className="text-[9px] font-normal text-muted-foreground">
            Details
          </span>
          <ChevronRight className="size-2.5 text-muted-foreground/70" />
        </UnstyledButton>
      </Badge>
      <AgentRunStatusDetailsDialog
        open={detailsOpen}
        onOpenChange={setDetailsOpen}
        statusReason={statusReason}
      />
    </span>
  );
}

export function AgentRunStatusDetailsDialog({
  open,
  onOpenChange,
  statusReason,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  statusReason: string;
}) {
  return (
    <StandardDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Run failed"
      description="The run reported this reason when it stopped."
      size="medium"
    >
      <LogConsole
        content={formatRunStatusReason(statusReason)}
        contentTone="error"
        copySuccessMessage="Run details copied to clipboard"
        className="h-64"
      />
    </StandardDialog>
  );
}

const CHIP_CLASS = {
  input: "border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300",
  attention:
    "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  failed: "border-destructive/20 bg-destructive/5 text-destructive",
};

const CHIP_DOT_CLASS = {
  input: "bg-blue-500",
  attention: "bg-amber-500",
  failed: "bg-destructive",
};

function formatRunStatusReason(reason: string): string {
  if (reason.trim() === "[object Object]") {
    return "No readable failure details were recorded for this run. Try resuming the run. If it fails again, check the new run's failure details.";
  }
  const bodyMarker = "Body: ";
  const bodyStart = reason.indexOf(bodyMarker);
  if (bodyStart === -1) return reason;

  const parsedBody = parseEmbeddedJson(
    reason.slice(bodyStart + bodyMarker.length),
  );
  if (parsedBody === null) return reason;

  const summary = reason.slice(0, bodyStart).trimEnd();
  return `${summary}\n\nBody:\n${JSON.stringify(parsedBody, null, 2)}`;
}

function parseEmbeddedJson(value: string): unknown | null {
  try {
    const parsed: unknown = JSON.parse(value.trim());
    return typeof parsed === "string" ? JSON.parse(parsed) : parsed;
  } catch {
    return null;
  }
}
