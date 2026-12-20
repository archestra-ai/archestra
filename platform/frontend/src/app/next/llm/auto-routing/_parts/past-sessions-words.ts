import { clientForExternalAgentIds } from "@archestra/shared";
import type { AutoRoutingBackfillState } from "@/lib/auto-routing.query";
import { formatCurrency } from "@/lib/utils/format-currency";

// What scanning and scoring past sessions did, in words, as the old router
// page had it (app/llm/auto-routing/_parts/past-sessions.tsx).

export type Backfill = NonNullable<AutoRoutingBackfillState["backfill"]>;
export type ScoreOffer = NonNullable<AutoRoutingBackfillState["scoreOffer"]>;
export type HistoryRow = AutoRoutingBackfillState["history"][number];

/** One history row in words: scans count sessions for free, scoring jobs score them for a cost. */
export function describeHistoryRow(row: HistoryRow): {
  what: string;
  detail: string | null;
  sessions: string;
  cost: string;
  running: boolean;
  failed: boolean;
} {
  const running = row.status === "running";
  const failed = row.status === "failed";
  const startedBy = row.startedByName
    ? `Started by ${row.startedByName}`
    : null;
  if (row.phase === "scan") {
    const what = running
      ? "Counting past sessions"
      : row.status === "cancelled"
        ? "Counting stopped"
        : failed
          ? "Counting failed"
          : `Found ${count(row.foundSessions)} past sessions`;
    return {
      what,
      detail:
        row.error ?? (row.startedByName ? startedBy : "Counted automatically"),
      sessions: running ? "—" : count(row.foundSessions),
      cost: "Free",
      running,
      failed,
    };
  }
  const scored = row.scoredSessions ?? 0;
  const what = running
    ? "Scoring past sessions"
    : row.status === "done"
      ? `Scored ${count(scored)} past sessions`
      : row.status === "superseded"
        ? `Stopped after ${count(scored)} sessions: the decision model changed`
        : failed
          ? `Scoring failed after ${count(scored)} sessions`
          : `Stopped after ${count(scored)} sessions`;
  const spent = formatCurrency(row.spentCostUsd);
  return {
    what,
    detail: row.error ?? startedBy,
    sessions: running ? `${count(scored)} scored` : count(scored),
    cost:
      running && row.maxCostUsd !== null
        ? `${spent} of ${formatCurrency(row.maxCostUsd)}`
        : spent,
    running,
    failed,
  };
}

/** A scan this recent is still a fair count; an older one is redone when the dialog opens. */
const SCAN_FRESH_MS = 24 * 60 * 60 * 1000;

/** True when the dialog should count again: the count is old, or it was stopped or failed. */
export function isScanStale(backfill: Backfill, now = Date.now()): boolean {
  if (
    backfill.phase === "scan" &&
    (backfill.status === "cancelled" || backfill.status === "failed")
  ) {
    return true;
  }
  return now - new Date(backfill.cutoff).getTime() > SCAN_FRESH_MS;
}

export const OTHER_CLIENTS = "Other";
const TOP_CLIENTS = 5;
/** Archestra agents record their delegation chain, agent ids joined by ":", as the client. */
const DELEGATION_CHAIN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})*$/;

export function clientLabel(client: string, appName: string): string {
  const family = clientForExternalAgentIds([client]);
  if (family) return family.label;
  return DELEGATION_CHAIN.test(client) ? `${appName} agents` : OTHER_CLIENTS;
}

/** Sessions per client, largest first; the tail past the top five folds into "Other". */
export function clientRows(
  breakdown: Backfill["breakdown"],
  appName: string,
): [label: string, sessions: number][] {
  const totals = new Map<string, number>();
  for (const row of breakdown) {
    const label = clientLabel(row.client, appName);
    totals.set(label, (totals.get(label) ?? 0) + row.sessions);
  }
  const ranked = [...totals]
    .filter(([label]) => label !== OTHER_CLIENTS)
    .sort(([, a], [, b]) => b - a);
  const other =
    (totals.get(OTHER_CLIENTS) ?? 0) +
    ranked.slice(TOP_CLIENTS).reduce((sum, [, sessions]) => sum + sessions, 0);
  return [
    ...ranked.slice(0, TOP_CLIENTS),
    ...(other > 0 ? [[OTHER_CLIENTS, other] as [string, number]] : []),
  ];
}

export function count(value: number): string {
  return value.toLocaleString("en-US");
}
