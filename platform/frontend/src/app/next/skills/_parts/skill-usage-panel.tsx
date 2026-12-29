"use client";

import { ChartNoAxesColumn, Search } from "lucide-react";
import { useMemo, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip as ChartTooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { EmptyCard } from "@/components/kit/empty-card";
import { Input } from "@/components/kit/field";
import { Skeleton } from "@/components/kit/skeleton";
import { Stat, StatGrid } from "@/components/kit/stat";
import {
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import {
  type SkillUsageReference,
  useSkillUsageStatistics,
} from "@/lib/skills/skill.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import {
  buildUsageModel,
  emptyUsageText,
  formatShare,
  type UsageDay,
  type UsageRow,
} from "./usage-model";

/** Past this many people the table is worth searching. */
const SEARCHABLE_FROM = 8;

/**
 * Who has run a skill, and when, drawn with the kit: the totals in one stat
 * card, activations per day in a chart card, and a table of everyone who ran
 * it. The skill page's Usage tab, and the usage dialog for MCP and plugin
 * skills.
 */
export function SkillUsagePanel({
  skillRef,
  enabled = true,
  allTime,
}: {
  skillRef: SkillUsageReference;
  enabled?: boolean;
  /** The skill's all-time count, since the panel covers a window only. */
  allTime?: { usageCount: number; lastUsedAt: string | null };
}) {
  const { data: stats, isPending } = useSkillUsageStatistics(
    enabled ? skillRef : null,
  );
  const model = useMemo(() => buildUsageModel(stats ?? null), [stats]);
  const { summary } = model;

  if (isPending) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-[76px] w-full rounded-lg" />
        <Skeleton className="h-64 w-full rounded-lg" />
        <Skeleton className="h-32 w-full rounded-lg" />
      </div>
    );
  }

  if (summary.totalUses === 0) {
    const empty = emptyUsageText(allTime, summary.windowDays, (iso) =>
      formatRelativeTimeFromNow(iso).toLowerCase(),
    );
    return (
      <EmptyCard
        icon={ChartNoAxesColumn}
        title={empty.title}
        description={empty.description}
      />
    );
  }

  const inTotal =
    allTime && allTime.usageCount > summary.totalUses
      ? `${allTime.usageCount.toLocaleString()} in total`
      : undefined;
  return (
    <div className="flex flex-col gap-8">
      <StatGrid>
        <Stat
          label={`Activations in the last ${summary.windowDays} days`}
          value={summary.totalUses.toLocaleString()}
          note={inTotal}
        />
        <Stat
          label={summary.actorCount === 1 ? "User" : "Users"}
          value={summary.actorCount.toLocaleString()}
        />
        <Stat
          label="Busiest day"
          value={summary.busiestDay?.label ?? "–"}
          note={
            summary.busiestDay
              ? `${summary.busiestDay.count.toLocaleString()} ${
                  summary.busiestDay.count === 1 ? "activation" : "activations"
                }`
              : undefined
          }
        />
      </StatGrid>

      <section aria-label="Activations per day" className="space-y-3">
        <h2 className="text-base leading-6 font-medium text-strong">
          Activations per day
        </h2>
        <Card>
          <div className="h-64 w-full text-xs">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                accessibilityLayer
                data={model.days}
                margin={{ top: 8, left: 0, right: 8, bottom: 0 }}
              >
                <CartesianGrid vertical={false} stroke="var(--border)" />
                <XAxis
                  dataKey="label"
                  tickLine={false}
                  axisLine={false}
                  tickMargin={8}
                  minTickGap={24}
                  tick={{ fill: "var(--muted-foreground)", fontSize: 12 }}
                />
                <YAxis
                  tickLine={false}
                  axisLine={false}
                  tickMargin={4}
                  width={32}
                  allowDecimals={false}
                  tick={{ fill: "var(--muted-foreground)", fontSize: 12 }}
                />
                <ChartTooltip
                  cursor={{ fill: "var(--muted)", fillOpacity: 0.6 }}
                  content={(props) => (
                    <DayTooltip
                      active={props.active}
                      day={props.payload?.[0]?.payload as UsageDay | undefined}
                      series={model.series}
                    />
                  )}
                />
                {model.series.map((entry) => (
                  <Bar
                    key={entry.key}
                    dataKey={entry.key}
                    name={entry.label}
                    stackId="uses"
                    fill={entry.color}
                    isAnimationActive={false}
                    radius={2}
                  />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
          <ul className="mt-4 flex flex-wrap gap-x-4 gap-y-2 text-xs text-muted-foreground">
            {model.series.map((entry) => (
              <li key={entry.key} className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden
                  className="size-2 shrink-0 rounded-sm"
                  style={{ backgroundColor: entry.color }}
                />
                <span className="truncate">{entry.label}</span>
              </li>
            ))}
          </ul>
        </Card>
      </section>

      <ActorTable actors={model.actors} totalUses={summary.totalUses} />
    </div>
  );
}

function DayTooltip({
  active,
  day,
  series,
}: {
  active?: boolean;
  day: UsageDay | undefined;
  series: { key: string; label: string; color: string }[];
}) {
  if (!active || !day) return null;
  const parts = series
    .map((entry) => ({ ...entry, count: Number(day[entry.key] ?? 0) }))
    .filter((entry) => entry.count > 0);
  if (parts.length === 0) return null;
  const total = parts.reduce((sum, entry) => sum + entry.count, 0);
  return (
    <div className="max-w-72 rounded-md border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md">
      <div className="flex items-baseline justify-between gap-4 font-medium">
        <span>{day.fullLabel}</span>
        <span className="font-normal text-muted-foreground tabular-nums">
          {total} {total === 1 ? "use" : "uses"}
        </span>
      </div>
      <ul className="mt-2 space-y-1">
        {parts.map((entry) => (
          <li key={entry.key} className="flex items-center gap-2">
            <span
              aria-hidden
              className="size-2 shrink-0 rounded-sm"
              style={{ backgroundColor: entry.color }}
            />
            <span className="min-w-0 flex-1 truncate">{entry.label}</span>
            <span className="tabular-nums">{entry.count}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

type SortState = { key: "name" | "total"; dir: "asc" | "desc" };

/** Everyone who ran the skill, searchable past eight and sortable. */
function ActorTable({
  actors,
  totalUses,
}: {
  actors: UsageRow[];
  totalUses: number;
}) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortState>({ key: "total", dir: "desc" });
  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const found = needle
      ? actors.filter((actor) => actor.search.includes(needle))
      : actors;
    const sign = sort.dir === "asc" ? 1 : -1;
    return [...found].sort((a, b) =>
      sort.key === "name"
        ? sign * a.label.localeCompare(b.label)
        : sign * (a.total - b.total),
    );
  }, [actors, query, sort]);

  return (
    <section aria-label="Activations by user" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base leading-6 font-medium text-strong">
          Activations by user{" "}
          <span className="font-normal text-muted-foreground tabular-nums">
            {query.trim()
              ? `${rows.length} of ${actors.length}`
              : actors.length.toLocaleString()}
          </span>
        </h2>
        {actors.length >= SEARCHABLE_FROM && (
          <Input
            type="search"
            aria-label="Search users"
            placeholder="Search users"
            prefix={<Search aria-hidden className="size-4" />}
            className="w-full sm:w-64"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        )}
      </div>
      <TableCard className="max-h-[26rem] overflow-y-auto">
        {rows.length === 0 ? (
          <TableEmpty title={`No users match "${query.trim()}"`} />
        ) : (
          <Table>
            <TableHeader className="sticky top-0 z-10">
              <Th
                sort={{
                  direction: sort.key === "name" ? sort.dir : null,
                  onSort: (dir) => setSort({ key: "name", dir }),
                }}
              >
                User
              </Th>
              <Th className="hidden w-[160px] @lg:table-cell">Share</Th>
              <Th
                align="end"
                className="w-[120px]"
                sort={{
                  direction: sort.key === "total" ? sort.dir : null,
                  onSort: (dir) => setSort({ key: "total", dir }),
                }}
              >
                Uses
              </Th>
            </TableHeader>
            <TableBody>
              {rows.map((actor) => (
                <Tr key={actor.id}>
                  <Td>
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden
                        className="size-2 shrink-0 rounded-sm"
                        style={{ backgroundColor: actor.color }}
                      />
                      <span className="min-w-0 truncate" title={actor.label}>
                        {actor.label}
                      </span>
                      {actor.badge && <Chip tone="muted">{actor.badge}</Chip>}
                    </div>
                  </Td>
                  <Td className="hidden @lg:table-cell">
                    <div
                      aria-hidden
                      className="h-1 w-full overflow-hidden rounded-full bg-muted"
                    >
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `${totalUses > 0 ? Math.max((actor.total / totalUses) * 100, 3) : 0}%`,
                          backgroundColor: actor.color,
                        }}
                      />
                    </div>
                  </Td>
                  <Td align="end" className="whitespace-nowrap">
                    {actor.total.toLocaleString()}
                    <span className="ml-2 text-xs text-muted-foreground">
                      {formatShare(actor.total, totalUses)}
                    </span>
                  </Td>
                </Tr>
              ))}
            </TableBody>
          </Table>
        )}
      </TableCard>
    </section>
  );
}
