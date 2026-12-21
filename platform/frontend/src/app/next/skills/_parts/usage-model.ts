import type { archestraApiTypes } from "@archestra/shared";

type UsageStatistics =
  archestraApiTypes.GetSkillUsageStatisticsResponses["200"];
type UsageActor = UsageStatistics["users"][number];

/**
 * The chart draws this many people in their own colour; the rest share one
 * "others" colour. The table below it still lists everyone.
 */
const MAX_NAMED_SERIES = 5;
const MAX_WINDOW_DAYS = 120;
const DEFAULT_WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const OTHERS_KEY = "others";
export const OTHERS_COLOR = "var(--muted-foreground)";

export type UsageSeries = {
  key: string;
  label: string;
  color: string;
};

export type UsageRow = {
  id: string;
  label: string;
  /** Set when the actor is not an ordinary person. */
  badge: string | null;
  color: string;
  total: number;
  /** Lower-cased name and badge, for the search. */
  search: string;
};

export type UsageDay = {
  label: string;
  fullLabel: string;
  [seriesKey: string]: string | number;
};

export type UsageModel = {
  series: UsageSeries[];
  actors: UsageRow[];
  days: UsageDay[];
  summary: {
    totalUses: number;
    actorCount: number;
    busiestDay: { label: string; count: number } | null;
    windowDays: number;
  };
};

/**
 * Turns the usage statistics into what the Usage tab draws: a series per
 * named person (and one for the rest), a bar per day of the window, a row
 * per person, and the totals. `now` is passed in so tests can pin the axis.
 */
export function buildUsageModel(
  stats: UsageStatistics | null,
  now: number = Date.now(),
): UsageModel {
  const actors = stats?.users ?? [];
  const named = actors.slice(0, MAX_NAMED_SERIES);
  const rest = actors.slice(MAX_NAMED_SERIES);
  const series: UsageSeries[] = named.map((actor, index) => ({
    key: `u${index}`,
    label: describeActor(actor).label,
    color: `var(--chart-${index + 1})`,
  }));
  if (rest.length > 0) {
    series.push({
      key: OTHERS_KEY,
      label: `${rest.length} ${rest.length === 1 ? "other" : "others"}`,
      color: OTHERS_COLOR,
    });
  }

  const rows: UsageRow[] = actors.map((actor, index) => {
    const described = describeActor(actor);
    return {
      id: actor.userId ?? `rank-${index}`,
      ...described,
      color:
        index < MAX_NAMED_SERIES ? `var(--chart-${index + 1})` : OTHERS_COLOR,
      total: actor.total,
      search: `${described.label} ${described.badge ?? ""}`.toLowerCase(),
    };
  });

  const keyByUserId = new Map<string | null, string>([
    ...named.map(
      (actor, index) => [actor.userId, `u${index}`] as [string | null, string],
    ),
    ...rest.map(
      (actor) => [actor.userId, OTHERS_KEY] as [string | null, string],
    ),
  ]);
  const countsByDay = new Map<string, Record<string, number>>();
  for (const bucket of stats?.daily ?? []) {
    const key = keyByUserId.get(bucket.userId);
    if (!key) continue;
    const day = countsByDay.get(bucket.date) ?? {};
    day[key] = (day[key] ?? 0) + bucket.count;
    countsByDay.set(bucket.date, day);
  }

  const { axisDays, windowDays } = describeWindow(stats?.since, now);
  const todayUtc = new Date(now).toISOString().slice(0, 10);
  const start =
    new Date(`${todayUtc}T00:00:00Z`).getTime() - (axisDays - 1) * DAY_MS;
  const days: UsageDay[] = Array.from({ length: axisDays }, (_, index) => {
    const date = new Date(start + index * DAY_MS);
    const isoDay = date.toISOString().slice(0, 10);
    return {
      label: date.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      }),
      fullLabel: date.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
      }),
      ...Object.fromEntries(series.map((entry) => [entry.key, 0])),
      ...countsByDay.get(isoDay),
    };
  });

  const totalUses = actors.reduce((sum, actor) => sum + actor.total, 0);
  const busiestDay = days.reduce<{ label: string; count: number } | null>(
    (best, day) => {
      const count = series.reduce(
        (sum, entry) => sum + Number(day[entry.key] ?? 0),
        0,
      );
      return count > (best?.count ?? 0) ? { label: day.label, count } : best;
    },
    null,
  );

  return {
    series,
    actors: rows,
    days,
    summary: {
      totalUses,
      actorCount: actors.filter((actor) => actor.userId !== null).length,
      busiestDay,
      windowDays,
    },
  };
}

/** "12%", "<1%"; the share of all activations one person made. */
export function formatShare(total: number, overall: number): string {
  if (overall <= 0) return "0%";
  const share = (total / overall) * 100;
  return share < 1 ? "<1%" : `${Math.round(share)}%`;
}

/** What an empty window means next to the skill's all-time count. */
export function emptyUsageText(
  allTime: { usageCount: number; lastUsedAt: string | null } | undefined,
  windowDays: number,
  lastUsedPhrase: (iso: string) => string,
): { title: string; description: string } {
  const title =
    allTime?.usageCount === 0
      ? "No activations yet"
      : `No activations in the last ${windowDays} days`;
  if (!allTime) {
    return { title, description: `This covers the last ${windowDays} days.` };
  }
  if (allTime.usageCount === 0) {
    return { title, description: "This skill has not been activated." };
  }
  const times = `${allTime.usageCount.toLocaleString()} ${
    allTime.usageCount === 1 ? "time" : "times"
  }`;
  const last = allTime.lastUsedAt
    ? `, most recently ${lastUsedPhrase(allTime.lastUsedAt)}`
    : "";
  return {
    title,
    description: `It has been activated ${times} in total${last}. This covers the last ${windowDays} days.`,
  };
}

// ===

function describeActor(actor: UsageActor): {
  label: string;
  badge: string | null;
} {
  if (actor.kind === "unattributed") {
    return { label: "Unattributed", badge: "No signed-in user" };
  }
  if (actor.kind === "service_account") {
    return {
      label: actor.name ?? "Deleted service account",
      badge: actor.name ? "Service account" : null,
    };
  }
  return { label: actor.name ?? "Deleted user", badge: null };
}

/**
 * The window's length ("the last N days") and the UTC days it touches, one
 * more when it doesn't start at midnight, so every bucket has a bar.
 */
function describeWindow(
  since: string | undefined,
  now: number,
): { axisDays: number; windowDays: number } {
  const start = since ? Date.parse(since) : Number.NaN;
  if (Number.isNaN(start)) {
    return { axisDays: DEFAULT_WINDOW_DAYS, windowDays: DEFAULT_WINDOW_DAYS };
  }
  const clamp = (days: number) => Math.min(Math.max(days, 1), MAX_WINDOW_DAYS);
  const startOfDay = (time: number) =>
    Date.parse(`${new Date(time).toISOString().slice(0, 10)}T00:00:00Z`);
  return {
    axisDays: clamp(
      Math.round((startOfDay(now) - startOfDay(start)) / DAY_MS) + 1,
    ),
    windowDays: clamp(Math.round((now - start) / DAY_MS)),
  };
}
