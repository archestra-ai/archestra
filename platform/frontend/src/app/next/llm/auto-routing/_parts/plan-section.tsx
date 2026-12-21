"use client";

import { type ReactNode, useState } from "react";
import { BUDGET_PRESET_LABELS } from "@/app/llm/auto-routing/_parts/budget-presets";
import { useFittedTierModels } from "@/app/llm/auto-routing/_parts/fitted-tier-models";
import {
  extraBudgetGain,
  type PlanSummary,
  parsePlanSummary,
} from "@/app/llm/auto-routing/_parts/plan-document";
import {
  TIER_COLOR,
  TIER_LABELS,
  TIER_NAMES,
  type TierName,
} from "@/app/llm/auto-routing/_parts/tiers";
import { Card } from "@/components/kit/card";
import { LoadError } from "@/components/kit/load-error";
import { Section } from "@/components/kit/section";
import { SegmentedControl } from "@/components/kit/segmented-control";
import { ShareBar, type ShareSeries } from "@/components/kit/share-bar";
import { Skeleton } from "@/components/kit/skeleton";
import { Stat, StatGrid } from "@/components/kit/stat";
import {
  type AutoRouter,
  type AutoRoutingUsageDays,
  useAutoRoutingPlan,
  useAutoRoutingUsage,
} from "@/lib/auto-routing.query";
import { formatCurrency } from "@/lib/utils/format-currency";
import { plural } from "./router-words";

type View = "plan" | "7" | "14";

const VIEWS: { value: View; label: string; ariaLabel: string }[] = [
  { value: "plan", label: "Plan", ariaLabel: "What the current plan expects" },
  {
    value: "7",
    label: "7 days",
    ariaLabel: "What it routed in the last 7 days",
  },
  {
    value: "14",
    label: "14 days",
    ariaLabel: "What it routed in the last 14 days",
  },
];

/**
 * The router's figures, one view at a time: what the current plan expects,
 * or what the router routed over the last 7 or 14 days.
 */
export function PlanSection({ settings }: { settings: AutoRouter }) {
  const [view, setView] = useState<View>("plan");
  return (
    <Section
      title="Plan"
      aside={
        <SegmentedControl
          className="ml-auto"
          size="sm"
          aria-label="Figures"
          value={view}
          onValueChange={setView}
          options={VIEWS}
        />
      }
    >
      {view === "plan" ? (
        <PlanFigures settings={settings} />
      ) : (
        <RoutedUsage
          settings={settings}
          days={Number(view) as AutoRoutingUsageDays}
        />
      )}
    </Section>
  );
}

/** The plan's date, for the chip under the router's name. */
export function useActivePlan(settings: AutoRouter | undefined) {
  return useAutoRoutingPlan(settings?.status.activePlan?.id ?? null);
}

// ===== Internal =====

/** The active plan's figures, or the same tiles empty while there is none. */
function PlanFigures({ settings }: { settings: AutoRouter }) {
  const { data: plan } = useActivePlan(settings);
  const tierModels = useFittedTierModels(
    plan?.tiersFingerprint ?? null,
    settings.tiers,
  );
  const summary = plan ? parsePlanSummary(plan.summary) : null;
  if (!settings.status.activePlan) {
    // Without a plan every session goes to the normal tier.
    const allNormal = TIER_NAMES.map((tier) => (tier === "normal" ? 1 : 0));
    const { budgetPreset, budgetUsdPerDay } = settings;
    return (
      <Figures
        tiles={
          <>
            <Stat
              label="Expected spend"
              value={null}
              pending
              note={
                budgetPreset
                  ? `${BUDGET_PRESET_LABELS[budgetPreset]} budget`
                  : budgetUsdPerDay !== null
                    ? `of ${formatCurrency(budgetUsdPerDay)} budget`
                    : undefined
              }
            />
            <Stat label="Quality vs all-smart" value={null} pending />
            <Stat label="Extra budget" value={null} pending />
            <Stat label="Sessions a day" value={null} pending />
          </>
        }
        rows={[
          { name: "Sessions", shares: allNormal },
          { name: "Tokens", shares: allNormal },
        ]}
        series={tierSeries(currentTierModels(settings))}
        legend={(i) =>
          `${percent(allNormal[i])} sessions, ${percent(allNormal[i])} tokens`
        }
      />
    );
  }
  if (!plan) return <FiguresSkeleton />;
  if (!summary || plan.budgetUsdPerDay === null) return null;
  // A plan fitted before the preset was picked keeps serving until a new one is.
  const preset =
    plan.generation === settings.generation ? settings.budgetPreset : null;
  return (
    <Figures
      tiles={
        <>
          <Stat
            label="Expected spend"
            value={`${formatCurrency(summary.expected_spend)}/day`}
            note={`of ${formatCurrency(plan.budgetUsdPerDay)} budget${preset ? `, ${BUDGET_PRESET_LABELS[preset]}` : ""}`}
          />
          <Stat
            label="Quality vs all-smart"
            value={percent(summary.value_size_weighted)}
          />
          <ExtraBudgetStat summary={summary} />
          <Stat
            label="Sessions a day"
            value={Math.round(summary.sessions_per_day).toLocaleString("en-US")}
          />
        </>
      }
      rows={[
        { name: "Sessions", shares: [...summary.tier_session_share] },
        { name: "Tokens", shares: [...summary.tier_token_share] },
      ]}
      series={tierSeries(tierModels)}
      legend={(i) =>
        `${percent(summary.tier_session_share[i])} sessions, ${percent(summary.tier_token_share[i])} tokens`
      }
    />
  );
}

function ExtraBudgetStat({ summary }: { summary: PlanSummary }) {
  const extra = extraBudgetGain(summary);
  if (!extra) return <Stat label="Extra budget" value={null} pending />;
  return (
    <Stat
      label={`Extra ${formatStep(extra.extraUsdPerDay)}/day`}
      value={`+${extra.points.toFixed(1)} points`}
      note="of quality"
    />
  );
}

/** What the router routed over the window, and what it saved against all-smart. */
function RoutedUsage({
  settings,
  days,
}: {
  settings: AutoRouter;
  days: AutoRoutingUsageDays;
}) {
  const query = useAutoRoutingUsage(days);
  if (query.isLoadingError) {
    return (
      <LoadError
        variant="inline"
        title={`Couldn't load the last ${days} days`}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const usage = query.data;
  if (!usage) return <FiguresSkeleton />;
  if (usage.requests === 0) {
    return (
      <Card className="text-sm text-muted-foreground">
        No requests went through this router in the last {usage.windowDays}{" "}
        days.
      </Card>
    );
  }

  const smartModel = settings.tiers.smart?.modelId ?? "the smart model";
  const saved =
    usage.allSmartCostUsd === null
      ? null
      : usage.allSmartCostUsd - usage.costUsd;
  const byTier = TIER_NAMES.map(
    (tier) =>
      usage.tiers.find((row) => row.tier === tier) ?? {
        tier,
        sessions: 0,
        requests: 0,
        costUsd: 0,
      },
  );

  return (
    <Figures
      tiles={
        <>
          <Stat
            label="Billed spend"
            value={formatCurrency(usage.costUsd)}
            note={`${formatCurrency(usage.costUsd / usage.windowDays)}/day on average`}
          />
          <Stat
            label={
              saved !== null && saved < 0
                ? "Extra vs all-smart"
                : "Saved vs all-smart"
            }
            value={saved === null ? null : formatCurrency(Math.abs(saved))}
            pending={saved === null}
            note={
              saved !== null && usage.allSmartCostUsd !== null
                ? allSmartNote(saved, usage.allSmartCostUsd, smartModel)
                : undefined
            }
          />
          <Stat
            label="Sessions"
            value={usage.sessions.toLocaleString("en-US")}
            note={plural(usage.requests, "request")}
          />
        </>
      }
      rows={[
        { name: "Sessions", shares: byTier.map((t) => t.sessions) },
        { name: "Spend", shares: byTier.map((t) => t.costUsd) },
      ]}
      series={tierSeries(currentTierModels(settings))}
      legend={(i) =>
        `${plural(byTier[i].sessions, "session")}, ${formatCurrency(byTier[i].costUsd)}`
      }
    />
  );
}

/** The figures as tiles in one card, then where sessions go in another. */
function Figures({
  tiles,
  rows,
  series,
  legend,
}: {
  tiles: ReactNode;
  rows: { name: string; shares: number[] }[];
  series: (ShareSeries & { model: string })[];
  legend: (index: number) => string;
}) {
  return (
    <div className="flex flex-col gap-3">
      <StatGrid>{tiles}</StatGrid>
      <Card>
        <ShareBar
          rows={rows}
          series={series}
          legend={(i) => (
            <span className="whitespace-normal [overflow-wrap:anywhere]">
              {series[i].label},{" "}
              <span className="font-mono">{series[i].model}</span>: {legend(i)}
            </span>
          )}
        />
      </Card>
    </div>
  );
}

function FiguresSkeleton() {
  return (
    <div className="flex flex-col gap-3" aria-busy>
      <Skeleton className="h-20 w-full rounded-lg" />
      <Skeleton className="h-24 w-full rounded-lg" />
    </div>
  );
}

function tierSeries(
  models: Record<TierName, string>,
): (ShareSeries & { model: string })[] {
  return TIER_NAMES.map((tier) => ({
    key: tier,
    label: TIER_LABELS[tier],
    color: TIER_COLOR[tier].css,
    model: models[tier],
  }));
}

function currentTierModels(settings: AutoRouter): Record<TierName, string> {
  return {
    fast: settings.tiers.fast?.modelId ?? "unknown",
    normal: settings.tiers.normal?.modelId ?? "unknown",
    smart: settings.tiers.smart?.modelId ?? "unknown",
  };
}

/** How routed spend compares with sending everything to the smart model; spend can exceed it when a cheaper tier is priced above the smart one. */
function allSmartNote(
  saved: number,
  allSmartCostUsd: number,
  smartModel: string,
): string {
  if (allSmartCostUsd <= 0) {
    return `compared with sending everything to ${smartModel}`;
  }
  const share = Math.round((100 * Math.abs(saved)) / allSmartCostUsd);
  return `${share}% ${saved < 0 ? "more" : "less"} than sending everything to ${smartModel}`;
}

function percent(share: number): string {
  return `${(share * 100).toFixed(1)}%`;
}

/** An extra-budget step (1, 2 or 5 × 10ⁿ) exactly: "$2", "$1,000", "$0.20", "$0.005". */
function formatStep(usd: number): string {
  return usd.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: usd < 1 ? 2 : 0,
    maximumFractionDigits: 3,
  });
}
