import type { archestraApiTypes } from "@archestra/shared";
import {
  type LimitCleanupInterval as BudgetCleanupInterval,
  DEFAULT_LIMIT_CLEANUP_INTERVAL,
} from "@/components/limit-cleanup-interval-select";

/**
 * How a limit reads: its units, its interval, its usage against the cap and
 * when it resets. Shared by the Limits page and its /next version, so both
 * say the same thing about the same limit.
 */

export type LimitData = archestraApiTypes.GetLimitsResponses["200"][number];
export type LimitCleanupInterval = BudgetCleanupInterval | "minute";
export type UsageStatus = "safe" | "warning" | "danger";
export type UsageSummary = {
  percentage: number;
  status: UsageStatus;
  actualUsage: number;
  actualLimit: number;
};

export const USAGE_STATUSES: UsageStatus[] = ["safe", "warning", "danger"];

/** The rule kinds the Limits page lists: spend, tokens and requests. */
export const LLM_LIMIT_TYPES: ReadonlyArray<LimitData["limitType"]> = [
  "token_cost",
  "requests",
  "tokens",
  "requests_per_minute",
  "tokens_per_minute",
];

export function getLimitModels(limit: { model?: unknown }): string[] {
  return Array.isArray(limit.model)
    ? limit.model.filter((model): model is string => typeof model === "string")
    : [];
}

/** Usage against the cap; 75% is near and 90% critical. */
export function getUsageStatus(limit: LimitData): UsageSummary {
  const actualUsage =
    limit.throughputUsage?.currentUsage ??
    (limit.modelUsage ?? []).reduce((sum, usage) => sum + usage.cost, 0);
  const actualLimit = limit.limitValue;
  const percentage = actualLimit > 0 ? (actualUsage / actualLimit) * 100 : 0;
  if (percentage >= 90) {
    return { percentage, status: "danger", actualUsage, actualLimit };
  }
  if (percentage >= 75) {
    return { percentage, status: "warning", actualUsage, actualLimit };
  }
  return { percentage, status: "safe", actualUsage, actualLimit };
}

/** Spend is known for every spend limit; tokens and requests only when counted. */
export function isUsageKnown(limit: LimitData): boolean {
  return limit.limitType === "token_cost" || Boolean(limit.throughputUsage);
}

export function formatCurrency(value: number, fractionDigits = 0) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(value);
}

export function limitMetricLabel(limit: Pick<LimitData, "limitType">) {
  return limit.limitType === "token_cost"
    ? "Spend"
    : limit.limitType === "requests_per_minute" ||
        limit.limitType === "requests"
      ? "Requests"
      : "Tokens";
}

export function formatLimitAmount(
  limit: Pick<LimitData, "limitType">,
  value: number,
  fractionDigits = 0,
) {
  if (limit.limitType === "token_cost")
    return formatCurrency(value, fractionDigits);
  return `${value.toLocaleString()} ${limitMetricLabel(limit).toLowerCase()}`;
}

export function getLimitInterval(
  limit: Pick<LimitData, "limitType" | "cleanupInterval">,
): LimitCleanupInterval {
  if (
    limit.limitType === "requests_per_minute" ||
    limit.limitType === "tokens_per_minute"
  ) {
    return "minute";
  }
  return limit.cleanupInterval ?? DEFAULT_LIMIT_CLEANUP_INTERVAL;
}

/** Spend limits on an hourly or longer window can be started over by hand. */
export function isResettableLimit(limit: LimitData): boolean {
  return (
    limit.limitType === "token_cost" && getLimitInterval(limit) !== "minute"
  );
}

/** "Resets Jan 1", or why the date is unknown; empty per minute. */
export function formatNextLimitReset(
  lastCleanup: LimitData["lastCleanup"],
  cleanupInterval: LimitCleanupInterval,
): string {
  if (cleanupInterval === "minute") return "";
  if (isCalendarCleanupInterval(cleanupInterval)) {
    return formatResetDate(
      getNextCalendarResetDate(new Date(), cleanupInterval),
    );
  }

  if (!lastCleanup) {
    return "Resets on next check";
  }

  const nextReset = addCleanupInterval(new Date(lastCleanup), cleanupInterval);
  if (Number.isNaN(nextReset.getTime())) {
    return "Reset schedule unavailable";
  }

  return formatResetDate(nextReset);
}

export function formatResetDate(date: Date): string {
  return `Resets ${date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year:
      date.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
  })}`;
}

export function isCalendarCleanupInterval(
  cleanupInterval: LimitCleanupInterval,
): cleanupInterval is CalendarInterval {
  return cleanupInterval.startsWith("calendar_");
}

export function getNextCalendarResetDate(
  date: Date,
  cleanupInterval: CalendarInterval,
): Date {
  const next = new Date(date);
  next.setHours(0, 0, 0, 0);

  switch (cleanupInterval) {
    case "calendar_day":
      next.setDate(next.getDate() + 1);
      return next;
    case "calendar_week_sunday": {
      const daysUntilSunday = (7 - next.getDay()) % 7 || 7;
      next.setDate(next.getDate() + daysUntilSunday);
      return next;
    }
    case "calendar_week_monday": {
      const daysUntilMonday = (8 - next.getDay()) % 7 || 7;
      next.setDate(next.getDate() + daysUntilMonday);
      return next;
    }
    case "calendar_month":
      next.setMonth(next.getMonth() + 1, 1);
      return next;
  }
}

// ===
// Internal helpers

type CalendarInterval = Extract<
  LimitCleanupInterval,
  | "calendar_day"
  | "calendar_week_sunday"
  | "calendar_week_monday"
  | "calendar_month"
>;

function addCleanupInterval(
  date: Date,
  cleanupInterval: LimitCleanupInterval,
): Date {
  const next = new Date(date);
  switch (cleanupInterval) {
    case "minute":
      return new Date(Math.floor(date.getTime() / 60000) * 60000 + 60000);
    case "1h":
      next.setHours(next.getHours() + 1);
      return next;
    case "12h":
      next.setHours(next.getHours() + 12);
      return next;
    case "24h":
      next.setDate(next.getDate() + 1);
      return next;
    case "1w":
      next.setDate(next.getDate() + 7);
      return next;
    case "1m":
      next.setMonth(next.getMonth() + 1);
      return next;
    case "calendar_day":
    case "calendar_week_sunday":
    case "calendar_week_monday":
    case "calendar_month":
      return getNextCalendarResetDate(next, cleanupInterval);
  }
}
