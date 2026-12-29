"use client";

import { History, Logs, MoreHorizontal, Square } from "lucide-react";
import { useState } from "react";
import { ConnectorRunDetailsDialog } from "@/app/knowledge/connectors/_parts/connector-run-details-dialog";
import type { RosterNoun } from "@/app/knowledge/connectors/_parts/roster-noun";
import { formatRunDuration } from "@/app/knowledge/connectors/_parts/run-duration";
import {
  type ConnectorRunItem,
  makeQueuedRow,
  RunResultsSummary,
} from "@/app/knowledge/connectors/_parts/run-results-summary";
import { Button } from "@/components/kit/button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import {
  FilterBar,
  type FilterCategory,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import { Pagination } from "@/components/kit/pagination";
import { Section } from "@/components/kit/section";
import {
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { useDialogUrlParam } from "@/lib/hooks/use-dialog-url-param";
import {
  useCancelConnectorRun,
  useConnectorRuns,
} from "@/lib/knowledge/connector.query";
import { useSearchParams } from "@/lib/navigation";
import { formatDate, formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { SyncStatusChip } from "../../../_parts/sync-status";

type RunType = "all" | "content" | "permission";
type RunStatus = "all" | NonNullable<ConnectorRunItem["status"]>;
type RunResult = "all" | "changes" | "no-changes";

const TYPE_OPTIONS: { value: RunType; label: string }[] = [
  { value: "all", label: "All runs" },
  { value: "content", label: "Documents" },
  { value: "permission", label: "Permissions" },
];
const STATUS_OPTIONS: { value: RunStatus; label: string }[] = [
  { value: "all", label: "All statuses" },
  { value: "running", label: "Running" },
  { value: "success", label: "Success" },
  { value: "completed_with_errors", label: "Completed with errors" },
  { value: "no_documents", label: "No documents" },
  { value: "failed", label: "Failed" },
  { value: "partial", label: "Partial" },
  { value: "cancelled", label: "Cancelled" },
  { value: "superseded", label: "Superseded" },
];
const RESULT_OPTIONS: { value: RunResult; label: string }[] = [
  { value: "all", label: "All results" },
  { value: "changes", label: "With changes" },
  { value: "no-changes", label: "No changes" },
];

/**
 * The run (status, family, start) keeps 240px; the result leaves when the
 * card is too narrow for both, and the logs still have it.
 */
const COLUMN = {
  result: "w-[320px] hidden @[36rem]:table-cell",
};

/**
 * A connector's sync runs: filters, the table, a run's logs (`?run=`), and
 * cancelling a running documents sync. A sync waiting for a worker shows as
 * a queued row on the unfiltered first page.
 */
export function SyncRunsSection({
  connectorId,
  isAutoSync,
  rosterNoun,
  initialRunType,
}: {
  connectorId: string;
  /** Only these connectors have permission runs, so only they get Type. */
  isAutoSync: boolean;
  rosterNoun: RosterNoun | undefined;
  initialRunType: RunType;
}) {
  const searchParams = useSearchParams();
  const [pageIndex, setPageIndex] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const [runType, setRunType] = useState<RunType>(initialRunType);
  const [status, setStatus] = useState<RunStatus>("all");
  const [result, setResult] = useState<RunResult>("all");

  // The details dialog fetches the run itself, so the URL id is enough.
  const runId = searchParams.get("run");
  const runDialog = useDialogUrlParam({
    paramName: "run",
    entityFromUrl: runId ? { id: runId } : null,
  });
  const [cancelling, setCancelling] = useState<ConnectorRunItem | null>(null);
  const cancelRun = useCancelConnectorRun();

  const query = useConnectorRuns({
    connectorId,
    limit: pageSize,
    offset: pageIndex * pageSize,
    // Without auto-sync there are only documents runs.
    runType: !isAutoSync ? "content" : runType === "all" ? undefined : runType,
    status: status === "all" ? undefined : status,
    result: result === "all" ? undefined : result,
  });
  const total = query.data?.pagination?.total ?? 0;

  // Queued rows are not runs: they never match a status or result filter and
  // never repeat on later pages.
  const runs = query.data?.data ?? [];
  const showQueued = pageIndex === 0 && status === "all" && result === "all";
  const rows: ConnectorRunItem[] = [
    ...(showQueued && query.data?.queued?.content && runType !== "permission"
      ? [makeQueuedRow("content")]
      : []),
    ...(showQueued &&
    isAutoSync &&
    query.data?.queued?.permission &&
    runType !== "content"
      ? [makeQueuedRow("permission")]
      : []),
    ...runs,
  ];

  const refilter =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      set(value);
      setPageIndex(0);
    };
  const category = <T extends string>(
    id: string,
    label: string,
    options: { value: T; label: string }[],
    value: T,
    set: (value: T) => void,
  ): FilterCategory => ({
    id,
    label,
    summary: options.find((option) => option.value === value)?.label ?? "",
    active: value !== "all",
    onClear: () => refilter(set)("all" as T),
    panel: (
      <FilterSingleChoice
        options={options}
        value={value}
        onChange={(next) => refilter(set)(next as T)}
      />
    ),
  });
  const categories: FilterCategory[] = [
    {
      ...category("type", "Type", TYPE_OPTIONS, runType, setRunType),
      visible: isAutoSync,
    },
    category("status", "Status", STATUS_OPTIONS, status, setStatus),
    category("result", "Result", RESULT_OPTIONS, result, setResult),
  ];
  const filtered = status !== "all" || result !== "all";
  const empty = query.isSuccess && rows.length === 0;

  return (
    <Section title="Sync runs">
      {query.isLoadingError ? (
        <LoadError
          title="Couldn't load the sync runs"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : empty && !filtered && runType === "all" ? (
        <EmptyCard
          icon={History}
          title="No sync runs yet"
          description="Sync now, or wait for the schedule; each run shows here with what it changed."
        />
      ) : (
        query.isSuccess && (
          <div className="flex flex-col gap-3">
            <FilterBar categories={categories} />
            <TableCard>
              {rows.length > 0 && (
                <Table>
                  <TableHeader>
                    <Th>Run</Th>
                    <Th className={COLUMN.result}>Result</Th>
                    <Th className="w-[96px] pr-4">
                      <span className="sr-only">Actions</span>
                    </Th>
                  </TableHeader>
                  <TableBody>
                    {rows.map((run) => (
                      <RunRow
                        key={run.id}
                        run={run}
                        isAutoSync={isAutoSync}
                        rosterNoun={rosterNoun}
                        onViewLogs={() => runDialog.open(run)}
                        onCancel={() => setCancelling(run)}
                      />
                    ))}
                  </TableBody>
                </Table>
              )}
              {rows.length === 0 && (
                <TableEmpty
                  title={
                    runType === "permission" && !filtered
                      ? "No permission sync runs yet"
                      : "No runs match your filters"
                  }
                  description={
                    runType === "permission" && !filtered
                      ? "The first one tags this connector's documents with who can read them at the source."
                      : "Try another filter."
                  }
                />
              )}
              <Pagination
                total={total}
                pageIndex={pageIndex}
                pageSize={pageSize}
                onChange={({ pageIndex: index, pageSize: size }) => {
                  setPageIndex(index);
                  setPageSize(size);
                }}
                noun="runs"
              />
            </TableCard>
          </div>
        )
      )}

      <ConnectorRunDetailsDialog
        connectorId={connectorId}
        runId={runDialog.entity?.id ?? null}
        onClose={runDialog.close}
      />
      <ConfirmDialog
        open={cancelling !== null}
        onOpenChange={(open) => !open && setCancelling(null)}
        title="Cancel this sync?"
        description="It stops at the next batch from the source. Documents it already indexed stay searchable."
        confirmLabel="Cancel sync"
        pendingLabel="Cancelling…"
        isPending={cancelRun.isPending}
        onConfirm={async () => {
          if (!cancelling) return;
          const done = await cancelRun.mutateAsync({
            connectorId,
            runId: cancelling.id,
          });
          if (done) setCancelling(null);
        }}
      />
    </Section>
  );
}

function RunRow({
  run,
  isAutoSync,
  rosterNoun,
  onViewLogs,
  onCancel,
}: {
  run: ConnectorRunItem;
  isAutoSync: boolean;
  rosterNoun: RosterNoun | undefined;
  onViewLogs: () => void;
  onCancel: () => void;
}) {
  const queued = run.status === "queued";
  const duration = queued
    ? null
    : formatRunDuration({
        startedAt: run.startedAt,
        completedAt: run.completedAt,
      });
  // Rows otherwise read the same to a screen reader; the start tells them apart.
  const which = run.startedAt
    ? `the run started ${formatDate({ date: run.startedAt })}`
    : "this run";
  const cancellable = run.status === "running" && run.runType === "content";
  return (
    <Tr>
      <Td>
        <div className="flex min-w-0 flex-col items-start gap-0.5">
          <SyncStatusChip status={run.status} />
          <span className="flex min-w-0 max-w-full gap-1 truncate text-xs text-muted-foreground">
            {isAutoSync && (
              <span>
                {run.runType === "permission" ? "Permissions" : "Documents"} ·
              </span>
            )}
            {run.startedAt && !queued ? (
              <>
                <Tooltip content={formatDate({ date: run.startedAt })}>
                  <span>
                    {formatRelativeTimeFromNow(run.startedAt, { strict: true })}
                  </span>
                </Tooltip>
                {duration && (
                  <span className="tabular-nums">· took {duration}</span>
                )}
              </>
            ) : (
              <span>waiting for a worker</span>
            )}
          </span>
        </div>
      </Td>
      <Td className={COLUMN.result}>
        <RunResultsSummary run={run} noun={rosterNoun} />
      </Td>
      <Td actions className="pr-4">
        {!queued && (
          <div className={cn("flex justify-end", TABLE_ROW_ACTION_CLASS)}>
            <Button
              variant="ghost"
              icon
              type="button"
              aria-label={`View logs of ${which}`}
              onClick={onViewLogs}
            >
              <Logs />
            </Button>
            {cancellable && (
              <Menu>
                <MenuTrigger asChild>
                  <Button
                    variant="ghost"
                    icon
                    type="button"
                    aria-label={`More actions for ${which}`}
                  >
                    <MoreHorizontal />
                  </Button>
                </MenuTrigger>
                <MenuContent align="end" className="w-56">
                  <MenuItem icon={<Logs />} onSelect={onViewLogs}>
                    View logs
                  </MenuItem>
                  <MenuItem destructive icon={<Square />} onSelect={onCancel}>
                    Cancel sync
                  </MenuItem>
                </MenuContent>
              </Menu>
            )}
          </div>
        )}
      </Td>
    </Tr>
  );
}
