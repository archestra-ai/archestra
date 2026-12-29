"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { PERMISSION_SYNC_FOLLOW_DOCUMENTS_SCHEDULE } from "@archestra/shared";
import { Fragment } from "react";
import { contentRunPhase } from "@/app/knowledge/connectors/_parts/content-run-phase";
import {
  GROUP_ROSTER_NOUN,
  type RosterNoun,
} from "@/app/knowledge/connectors/_parts/roster-noun";
import { Progress } from "@/components/ui/progress";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

/**
 * A connector's sync runs, shared by its old page and its /next page: the
 * one-line result of a run, the synthetic row for a sync still waiting for
 * a worker, and the permission sync interval in words.
 */

export type ConnectorRunItem =
  archestraApiTypes.GetConnectorRunsResponses["200"]["data"][number];

const QUEUED_ROW_ID_PREFIX = "queued-";

/**
 * Synthetic table row for a sync that is enqueued but not yet claimed by a
 * worker — there is no run row in the database to show yet. Lifecycle cells
 * (started/completed/result/logs) all guard on the "queued" status, so only
 * the fields they read are populated.
 */
export function makeQueuedRow(
  runType: "content" | "permission",
): ConnectorRunItem {
  return {
    id: `${QUEUED_ROW_ID_PREFIX}${runType}`,
    status: "queued",
    runType,
    startedAt: null,
    completedAt: null,
  } as unknown as ConnectorRunItem;
}

/**
 * Compact family-aware run outcome for the merged Sync Runs table. Completed
 * runs read as outcomes: only what changed, or "No changes". A RUNNING
 * content run reads as its current step — "Ingesting documents 14/23", then
 * "Embedding batch 80/459" — one step at a time; failed runs and in-flight
 * permission passes keep the counter set, counting up from zero, because a
 * live counter that has not moved yet still has to be visible. A settled full
 * permission reconcile is labelled as one and reports its scope plus whatever
 * moved. Full numbers live in the run details dialog.
 */
export function RunResultsSummary({
  run,
  noun = GROUP_ROSTER_NOUN,
}: {
  run: ConnectorRunItem;
  noun?: RosterNoun;
}) {
  if (run.status === "queued") {
    return (
      <div className="text-sm text-muted-foreground">Waiting for a worker…</div>
    );
  }
  if (run.runType === "permission") {
    const stats = run.stats;
    if (!stats) return <div className="text-muted-foreground">-</div>;

    const accessListsUpdated = stats.containersChanged ?? 0;
    const membersRemoved = stats.membershipsRemoved ?? 0;
    const permissionsItem = countedItem(
      stats.aclsChanged,
      "permission updated",
      "permissions updated",
    );
    const accessListsItem = countedItem(
      accessListsUpdated,
      "access list updated",
      "access lists updated",
    );
    const memberItems: RunStatItem[] = [
      ...(stats.membershipsUpserted > 0
        ? [
            countedItem(
              stats.membershipsUpserted,
              `${noun.singular} member updated`,
              `${noun.singular} members updated`,
            ),
          ]
        : []),
      ...(membersRemoved > 0
        ? [
            countedItem(
              membersRemoved,
              `${noun.singular} member removed`,
              `${noun.singular} members removed`,
            ),
          ]
        : []),
    ];
    const lockedItem: RunStatItem = {
      ...countedItem(stats.failClosed, "doc locked", "docs locked"),
      warn: stats.failClosed > 0,
    };
    const groupsItem: RunStatItem = stats.groupSyncFailed
      ? { label: `${noun.singular} sync failed`, warn: true }
      : countedItem(
          stats.groupsSynced,
          `${noun.singular} checked`,
          `${noun.plural} checked`,
        );
    // A pass that could not READ a project's permissions hid everything in it.
    // It must never settle as "no changes" — from the outside that is
    // indistinguishable from a pass that found nothing to do.
    const unreadable = stats.containerAudienceFailures ?? 0;
    const unreadableItem: RunStatItem = {
      ...countedItem(
        unreadable,
        "access list unreadable",
        "access lists unreadable",
      ),
      warn: true,
    };

    // What this pass actually changed. Zero-valued counters are dropped: a
    // settled run is read for its outcome, and "0 permissions updated · 0
    // access lists updated · 0 docs locked" is three ways of saying nothing
    // happened — the noise that buried the one number that did move.
    const changes = [
      ...(stats.aclsChanged > 0 ? [permissionsItem] : []),
      ...(accessListsUpdated > 0 ? [accessListsItem] : []),
      ...memberItems,
      ...(stats.failClosed > 0 ? [lockedItem] : []),
      ...(unreadable > 0 ? [unreadableItem] : []),
      ...(stats.groupSyncFailed ? [groupsItem] : []),
    ];

    if (run.status === "success" && stats.mode === "delta") {
      if (changes.length === 0) {
        return noChangesVerdict;
      }
      return <RunStatLine items={changes} />;
    }

    // A settled FULL reconcile says so in words rather than by being the row
    // with the long listing. What it changed comes first — the scope counters
    // are the same every pass, so they are what should fall into the overflow
    // when the line runs out of room.
    if (run.status === "success") {
      return (
        <RunStatLine
          items={[
            { label: "Full reconcile" },
            ...changes,
            { value: stats.docsScanned, label: "docs checked" },
            ...(stats.groupSyncFailed ? [] : [groupsItem]),
          ]}
        />
      );
    }

    // Every settled success returned above, so this is a run still going or
    // one that ended badly: show progress against the total when there is one.
    const checked =
      stats.totalDocs > 0
        ? `${stats.docsScanned.toLocaleString()} / ${stats.totalDocs.toLocaleString()}`
        : stats.docsScanned;
    return (
      <RunStatLine
        items={[
          { value: checked, label: "docs checked" },
          permissionsItem,
          accessListsItem,
          ...(unreadable > 0 ? [unreadableItem] : []),
          lockedItem,
          groupsItem,
          ...memberItems,
        ]}
      />
    );
  }

  const phase = contentRunPhase(run);
  if (phase) {
    return (
      <div className="flex items-center gap-2">
        {phase.progress !== null && (
          <Progress value={phase.progress} className="h-1 w-16 shrink-0" />
        )}
        <span className="text-sm text-muted-foreground whitespace-nowrap">
          {phase.label}
        </span>
      </div>
    );
  }
  const ingested = run.documentsIngested ?? 0;
  if (run.status === "success") {
    if (ingested === 0) {
      return noChangesVerdict;
    }
    return <RunStatLine items={[{ value: ingested, label: "ingested" }]} />;
  }
  const processed = run.documentsProcessed ?? 0;
  const total = run.totalItems;
  return (
    <RunStatLine
      items={[
        {
          value:
            total != null && total > 0
              ? `${processed.toLocaleString()} / ${total.toLocaleString()}`
              : processed,
          label: "processed",
        },
        { value: ingested, label: "ingested" },
      ]}
    />
  );
}

/** The settled-run outcome shared by both run families. */
const noChangesVerdict = (
  <div className="text-sm text-muted-foreground">No changes</div>
);

type RunStatItem = { value?: number | string; label: string; warn?: boolean };

/** `1 access list updated` / `3 access lists updated`. */
function countedItem(
  value: number,
  singularLabel: string,
  pluralLabel: string,
): RunStatItem {
  return { value, label: value === 1 ? singularLabel : pluralLabel };
}

/** One results line: `<value> <muted label>` items joined by muted dots. */
function RunStatLine({ items }: { items: RunStatItem[] }) {
  const { visible, overflow } = splitRunStatItems(items);

  return (
    <div className="text-sm">
      {visible.map((item, index) => {
        const value = formatRunStatValue(item.value);
        return (
          <Fragment key={item.label}>
            {index > 0 && <span className="text-muted-foreground"> · </span>}
            {item.warn ? (
              <span className="text-amber-600">
                {value != null ? `${value} ` : ""}
                {item.label}
              </span>
            ) : (
              <>
                {value != null && `${value} `}
                <span className="text-muted-foreground">{item.label}</span>
              </>
            )}
          </Fragment>
        );
      })}
      {overflow.length > 0 && (
        <>
          <span className="text-muted-foreground"> · </span>
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="cursor-default text-muted-foreground underline decoration-dotted underline-offset-2">
                +{overflow.length} more
              </span>
            </TooltipTrigger>
            <TooltipContent className="max-w-xs">
              <div className="space-y-0.5">
                {overflow.map((item) => (
                  <div key={item.label}>
                    {formatRunStatValue(item.value)} {item.label}
                  </div>
                ))}
              </div>
            </TooltipContent>
          </Tooltip>
        </>
      )}
    </div>
  );
}

/** Longest one-line result before the tail collapses behind "+N more". */
const MAX_VISIBLE_RUN_STATS = 3;

/**
 * Keeps a result line to one row. Anything a run flagged (locked documents,
 * an unreadable access list, a failed group refresh) stays on screen however
 * long the line gets — those are the reason to look at the row at all; the
 * unremarkable counters past the cap collapse into the overflow tooltip.
 */
function splitRunStatItems(items: RunStatItem[]): {
  visible: RunStatItem[];
  overflow: RunStatItem[];
} {
  const visible: RunStatItem[] = [];
  const overflow: RunStatItem[] = [];
  for (const item of items) {
    if (item.warn || visible.length < MAX_VISIBLE_RUN_STATS) {
      visible.push(item);
    } else {
      overflow.push(item);
    }
  }
  return { visible, overflow };
}

function formatRunStatValue(value: RunStatItem["value"]) {
  return typeof value === "number" ? value.toLocaleString() : value;
}

/** "Every 30 minutes" / "Every 6 hours" from an interval in seconds. */
export function formatSyncFrequency(intervalSeconds: number): string {
  if (intervalSeconds === PERMISSION_SYNC_FOLLOW_DOCUMENTS_SCHEDULE) {
    return "Follows the documents sync schedule";
  }
  const minutes = Math.round(intervalSeconds / 60);
  if (minutes < 60 || minutes % 60 !== 0) {
    return `Every ${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  const hours = minutes / 60;
  return `Every ${hours} hour${hours === 1 ? "" : "s"}`;
}
