import type { CostExport } from "@/lib/cost-export.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";

/**
 * Where a cost export stands: its health, how far behind its files are, and
 * when the next one is due. Shared by the FinOps Export table and its /next
 * version.
 */

/** How a cost export's runs are going: what needs attention comes first. */
export type Health = "failing" | "waiting" | "healthy" | "paused";

/** A run is queued or in progress, or its Run now request is in flight. */
export function isRunning(
  costExport: CostExport,
  runningId: string | null,
): boolean {
  return costExport.running || runningId === costExport.id;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** A period is written this long after it ends (mirrors the backend). */
export const SETTLE_MS = 15 * 60 * 1000;

/** Default order: what needs attention first, deliberate pauses last. */
export const HEALTH_ORDER: Health[] = [
  "failing",
  "waiting",
  "healthy",
  "paused",
];

export function healthOf(costExport: CostExport): Health {
  if (!costExport.enabled) return "paused";
  if (costExport.lastRunStatus === "failed") return "failing";
  if (!costExport.lastRunAt) return "waiting";
  return "healthy";
}

export function periodMs(costExport: CostExport): number {
  return costExport.schedule === "daily" ? DAY_MS : HOUR_MS;
}

/** Start of the period `at` falls in, in UTC. */
function periodStart(at: number, costExport: CostExport): number {
  const date = new Date(at);
  date.setUTCMinutes(0, 0, 0);
  if (costExport.schedule === "daily") date.setUTCHours(0);
  return date.getTime();
}

/** Completed periods that are due but not yet written. */
export function periodsBehind(costExport: CostExport, now: number): number {
  const latestEnd = periodStart(now - SETTLE_MS, costExport);
  const through = new Date(costExport.exportedThrough).getTime();
  return Math.max(0, Math.floor((latestEnd - through) / periodMs(costExport)));
}

const UTC_DATE_TIME = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});
const UTC_TIME = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});
const UTC_DATE = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

export function utcDateTime(at: number | string): string {
  return `${UTC_DATE_TIME.format(new Date(at))} UTC`;
}

/** "14:00–15:00 UTC" for an hour, "Nov 10 UTC" for a day. */
export function periodLabel(start: number, costExport: CostExport): string {
  if (costExport.schedule === "daily") {
    return `${UTC_DATE.format(new Date(start))} UTC`;
  }
  return `${UTC_TIME.format(new Date(start))}–${UTC_TIME.format(new Date(start + HOUR_MS))} UTC`;
}

export function behindLabel(count: number, costExport: CostExport): string {
  const unit = costExport.schedule === "daily" ? "day" : "hour";
  return `${count} ${unit}${count === 1 ? "" : "s"} behind`;
}

/** When the scheduler next retries a failing export (it backs off). */
export function retryLabel(nextRetryAt: string | null, now: number): string {
  if (!nextRetryAt || new Date(nextRetryAt).getTime() <= now) {
    return "Retrying soon";
  }
  return `Retry ${formatRelativeTimeFromNow(nextRetryAt, { strict: true })}`;
}
