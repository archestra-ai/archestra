"use client";

import {
  CalendarClock,
  FileSpreadsheet,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  RotateCw,
  Trash2,
  Wrench,
} from "lucide-react";
import type { ReactNode } from "react";
import {
  behindLabel,
  type Health,
  periodLabel,
  periodMs,
  periodsBehind,
  retryLabel,
  SETTLE_MS,
  utcDateTime,
} from "@/app/llm/(costs)/cost-exports/_parts/cost-export-health.utils";
import {
  BlobProviderLogo,
  blobProviderLocation,
} from "@/components/blob-provider-logo";
import { Button, PlainButton } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import { Spinner } from "@/components/kit/skeleton";
import {
  TABLE_ROW_ACTION_CLASS,
  TableRowSelect,
  Td,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import type { BlobProvider } from "@/lib/blob-provider.query";
import type { CostExport } from "@/lib/cost-export.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";

/**
 * The exports table's columns. Next file leaves first as the card narrows,
 * then Destination, then Written through, so the name keeps its 240px.
 */
export const EXPORT_COLUMN = {
  destination: "w-[160px] hidden @[38rem]:table-cell",
  writtenThrough: "w-[144px] hidden @[28rem]:table-cell",
  nextFile: "w-[144px] hidden @[47rem]:table-cell",
  actions: "w-[60px] pr-4",
} as const;

export type ExportRowData = {
  costExport: CostExport;
  health: Health;
  provider: BlobProvider | undefined;
};

/** Why an action is refused here, or undefined when it may be taken. */
export type ExportRowReasons = { update?: string; remove?: string };

export const HEALTH_LABELS: Record<Health, string> = {
  failing: "Failing",
  waiting: "Waiting for first file",
  healthy: "Healthy",
  paused: "Paused",
};

/**
 * One cost export: its name and health, where it writes, how far its files
 * reach and when the next is due. A failing export shows the error under
 * its name, with Fix destination and Retry in its menu.
 */
export function ExportRow({
  row,
  now,
  running,
  checked,
  anySelected,
  reasons,
  onCheck,
  onEdit,
  onRun,
  onSetEnabled,
  onFixDestination,
  onDelete,
}: {
  row: ExportRowData;
  now: number;
  /** A run is queued or in progress. */
  running: boolean;
  checked: boolean;
  anySelected: boolean;
  reasons: ExportRowReasons;
  onCheck: (checked: boolean) => void;
  onEdit: () => void;
  onRun: () => void;
  onSetEnabled: (enabled: boolean) => void;
  /** Absent when the destination is unknown to this reader. */
  onFixDestination?: () => void;
  onDelete: () => void;
}) {
  const { costExport, health } = row;
  const failing = health === "failing";
  return (
    <Tr selected={checked}>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={<FileSpreadsheet aria-hidden />}
            label={`Select ${costExport.name}`}
            checked={checked}
            anySelected={anySelected}
            onCheckedChange={onCheck}
          />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <PlainButton
                onClick={onEdit}
                className="min-w-0 truncate rounded-sm text-left font-medium text-strong underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50"
              >
                {costExport.name}
              </PlainButton>
              <HealthChip health={health} running={running} />
            </div>
            {failing ? (
              <FailureLine costExport={costExport} />
            ) : (
              <p className="truncate text-xs text-muted-foreground">
                {costExport.schedule === "hourly" ? "Hourly" : "Daily"}
                {health === "healthy" &&
                  `, last file ${formatRelativeTimeFromNow(costExport.lastRunAt, { strict: true })}`}
              </p>
            )}
          </div>
        </div>
      </Td>
      <Td className={EXPORT_COLUMN.destination}>
        <Destination row={row} />
      </Td>
      <Td className={EXPORT_COLUMN.writtenThrough}>
        <WrittenThrough row={row} now={now} />
      </Td>
      <Td className={EXPORT_COLUMN.nextFile}>
        <NextFile row={row} now={now} running={running} />
      </Td>
      <Td actions className={EXPORT_COLUMN.actions}>
        <div className={cn("flex justify-end", TABLE_ROW_ACTION_CLASS)}>
          <Menu>
            <MenuTrigger asChild>
              <Button
                variant="ghost"
                icon
                type="button"
                aria-label={`More actions for ${costExport.name}`}
              >
                <MoreHorizontal />
              </Button>
            </MenuTrigger>
            <MenuContent align="end" className="w-72">
              <MenuItem
                icon={failing ? <RotateCw /> : <Play />}
                description={
                  failing
                    ? "Writes again from the last good period"
                    : "Writes the latest finished period now, replacing its file"
                }
                reason={reasons.update ?? (running ? "Running now" : undefined)}
                onSelect={onRun}
              >
                {failing ? "Retry" : "Run now"}
              </MenuItem>
              {failing && onFixDestination && (
                <MenuItem icon={<Wrench />} onSelect={onFixDestination}>
                  Fix destination
                </MenuItem>
              )}
              <MenuItem
                icon={<Pencil />}
                reason={reasons.update}
                onSelect={onEdit}
              >
                Edit
              </MenuItem>
              <MenuItem
                icon={costExport.enabled ? <Pause /> : <Play />}
                reason={reasons.update}
                onSelect={() => onSetEnabled(!costExport.enabled)}
              >
                {costExport.enabled ? "Pause" : "Resume"}
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                destructive
                icon={<Trash2 />}
                reason={reasons.remove}
                onSelect={onDelete}
              >
                Delete
              </MenuItem>
            </MenuContent>
          </Menu>
        </div>
      </Td>
    </Tr>
  );
}

// ===

function HealthChip({ health, running }: { health: Health; running: boolean }) {
  if (running) {
    return (
      <Chip tone="info" icon={<Spinner className="size-3" />}>
        {health === "failing" ? "Retrying" : "Writing now"}
      </Chip>
    );
  }
  if (health === "failing") {
    return (
      <Chip tone="destructive" dot>
        {HEALTH_LABELS.failing}
      </Chip>
    );
  }
  if (health === "waiting") {
    return (
      <Chip tone="info" dot>
        {HEALTH_LABELS.waiting}
      </Chip>
    );
  }
  if (health === "paused") {
    return (
      <Chip tone="neutral" dot="hollow">
        {HEALTH_LABELS.paused}
      </Chip>
    );
  }
  return null;
}

/**
 * The last error, one line; pointing at it shows the whole error, when the
 * write was tried and what is safe.
 */
function FailureLine({ costExport }: { costExport: CostExport }) {
  const error = costExport.lastRunError || "The last run failed.";
  return (
    <Tooltip
      content={
        <span className="flex flex-col gap-2">
          <span className="font-medium">
            {costExport.blobProviderName} rejected the last write
          </span>
          <span className="font-mono break-words">{error}</span>
          <span className="text-muted-foreground">
            {costExport.lastRunAt
              ? `Tried ${formatRelativeTimeFromNow(costExport.lastRunAt)}, ${utcDateTime(costExport.lastRunAt)}. `
              : ""}
            Files before {utcDateTime(costExport.exportedThrough)} are safe. It
            retries from there on its own, less often the longer it fails (up to
            hourly). Fix the destination, then Retry to confirm.
          </span>
        </span>
      }
    >
      <p
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focus opens the error for keyboard users
        tabIndex={0}
        className="cursor-help truncate rounded-sm text-xs text-destructive underline decoration-dotted underline-offset-2 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        {error}
      </p>
    </Tooltip>
  );
}

function Destination({ row }: { row: ExportRowData }) {
  const { costExport, provider } = row;
  const root = provider ? blobProviderLocation(provider).uri : "";
  const path = `${root}${costExport.pathPrefix ? `${costExport.pathPrefix}/` : ""}`;
  return (
    <div className="flex min-w-0 items-center gap-2">
      {provider && <BlobProviderLogo type={provider.type} size={16} />}
      <div className="min-w-0">
        <Truncate>{costExport.blobProviderName}</Truncate>
        {path && (
          <Truncate className="font-mono text-xs text-muted-foreground">
            {path}
          </Truncate>
        )}
      </div>
    </div>
  );
}

function TwoLines({
  first,
  second,
  className,
  title,
}: {
  first: ReactNode;
  second: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <div className="min-w-0" title={title}>
      <p className={cn("truncate", className)}>{first}</p>
      <p className="truncate text-xs text-muted-foreground">{second}</p>
    </div>
  );
}

function WrittenThrough({ row, now }: { row: ExportRowData; now: number }) {
  const { costExport, health } = row;
  if (health === "waiting") {
    return (
      <TwoLines
        first="Nothing yet"
        className="text-muted-foreground"
        second={`Starts ${utcDateTime(costExport.exportedThrough)}`}
      />
    );
  }
  const behind = periodsBehind(costExport, now);
  // One period behind is the normal gap between "due" and the next tick.
  const lagging =
    health !== "paused" &&
    (behind >= 2 || (health === "failing" && behind >= 1));
  return (
    <TwoLines
      title={new Date(costExport.exportedThrough).toISOString()}
      first={formatRelativeTimeFromNow(costExport.exportedThrough, {
        strict: true,
      })}
      className={cn(lagging && "text-warning")}
      second={
        lagging
          ? behindLabel(behind, costExport)
          : utcDateTime(costExport.exportedThrough)
      }
    />
  );
}

function NextFile({
  row,
  now,
  running,
}: {
  row: ExportRowData;
  now: number;
  running: boolean;
}) {
  const { costExport, health } = row;
  if (running) {
    return (
      <span className="inline-flex items-center gap-2 text-muted-foreground">
        <Spinner className="size-3.5" />
        Writing now
      </span>
    );
  }
  if (health === "paused") {
    return (
      <TwoLines
        first="Paused"
        className="text-muted-foreground"
        second="Resume to continue"
      />
    );
  }
  const start = new Date(costExport.exportedThrough).getTime();
  const due = start + periodMs(costExport) + SETTLE_MS;
  const overdue = due <= now;
  return (
    <TwoLines
      className={cn(
        "flex items-center gap-1",
        overdue && health === "failing" && "text-destructive",
      )}
      first={
        <>
          <CalendarClock
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <span className="truncate">
            {overdue
              ? health === "failing"
                ? retryLabel(costExport.nextRetryAt, now)
                : "Catching up"
              : formatRelativeTimeFromNow(new Date(due), { strict: true })}
          </span>
        </>
      }
      second={periodLabel(start, costExport)}
    />
  );
}
