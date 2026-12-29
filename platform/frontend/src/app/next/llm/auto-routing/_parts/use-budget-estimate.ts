"use client";

import { useRef } from "react";
import { parsePlanSummary } from "@/app/llm/auto-routing/_parts/plan-document";
import { coldStartProgress } from "@/app/llm/auto-routing/_parts/router-status";
import { TIER_NAMES } from "@/app/llm/auto-routing/_parts/tiers";
import {
  type AutoRouter,
  useSimulateAutoRouting,
} from "@/lib/auto-routing.query";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import { formatCurrency } from "@/lib/utils/format-currency";
import { type BudgetMode, validateBudget } from "./router-form";

export type BudgetSplit = {
  budgetUsdPerDay: number;
  shares: readonly [number, number, number];
};

/**
 * The selected budget re-solved on today's traffic with the saved tiers: its
 * cost and the share of sessions each tier would get. A custom budget is
 * estimated once typing pauses; the last split stays up, dimmed, meanwhile.
 */
export function useBudgetEstimate({
  mode,
  budgetText,
  expectedTrafficFactor,
  settings,
  tiersEdited,
  eligibilityEdited,
  draftReadsPastSessions,
}: {
  mode: BudgetMode;
  budgetText: string;
  /** The factor being edited; null while it is invalid. */
  expectedTrafficFactor: number | null;
  settings: AutoRouter | null;
  tiersEdited: boolean;
  /** Whether the draft learns from past sessions or decides with another model than the saved router. */
  eligibilityEdited: boolean;
  draftReadsPastSessions: boolean;
}): { split: BudgetSplit | null; stale: boolean; note: string | null } {
  const tiersSaved =
    settings !== null &&
    TIER_NAMES.every((tier) => settings.tiers[tier] !== null);
  const coldStart = settings?.status.coldStart ?? {
    scorerVersionId: "",
    sessions: 0,
    required: 1,
    pastSessions: 0,
  };
  const ready =
    tiersSaved &&
    !tiersEdited &&
    !eligibilityEdited &&
    coldStart.sessions >= coldStart.required;
  const budget = Number(budgetText);
  const debouncedBudget = useDebouncedValue(budget, 400);
  const debouncedFactor = useDebouncedValue(expectedTrafficFactor, 400);
  const customValid = validateBudget(budgetText) === null;
  // At the factor as typed, applied as a fit applies it: to past traffic only.
  const factor =
    expectedTrafficFactor !== null && debouncedFactor === expectedTrafficFactor
      ? expectedTrafficFactor
      : null;
  const body: Parameters<typeof useSimulateAutoRouting>[0] =
    !ready || factor === null
      ? null
      : mode !== "custom"
        ? { budgetPreset: mode, expectedTrafficFactor: factor }
        : customValid && debouncedBudget === budget
          ? { budgetUsdPerDay: budget, expectedTrafficFactor: factor }
          : null;
  const { data, isFetching, isError } = useSimulateAutoRouting(body);
  const summary =
    body && data?.status === "feasible" ? parsePlanSummary(data.summary) : null;
  const current: BudgetSplit | null =
    data?.status === "feasible" && summary
      ? {
          budgetUsdPerDay: data.budgetUsdPerDay,
          shares: summary.tier_session_share,
        }
      : null;
  // The last split shown, kept up (dimmed) while the next one loads.
  const lastRef = useRef<BudgetSplit | null>(null);
  if (current) lastRef.current = current;
  const last = lastRef.current;

  if (!settings) {
    return {
      split: null,
      stale: false,
      note: draftReadsPastSessions
        ? "A new router starts from the organization's scored past sessions. Save to see where sessions would land."
        : "A new router starts cold: every session runs on the normal model until it has scored enough of its own.",
    };
  }
  if (!tiersSaved || tiersEdited) {
    return {
      split: null,
      stale: false,
      note: "Save the models to see where sessions would land.",
    };
  }
  if (eligibilityEdited) {
    return {
      split: null,
      stale: false,
      note: "Save to see where sessions would land with these past sessions.",
    };
  }
  if (coldStart.sessions < coldStart.required) {
    return {
      split: null,
      stale: false,
      note: `Set once enough sessions are scored: ${coldStartProgress(coldStart)}. Until then, the router uses the normal model.`,
    };
  }
  if (mode === "custom" && !customValid) {
    return { split: null, stale: false, note: null };
  }
  if (data?.status === "infeasible" && !isFetching) {
    return {
      split: null,
      stale: false,
      note: `Today's traffic needs at least ${formatCurrency(data.minBudgetUsdPerDay)}/day.`,
    };
  }
  if (current && !isFetching) {
    return { split: current, stale: false, note: null };
  }
  if (last && !isError) return { split: last, stale: true, note: null };
  return {
    split: null,
    stale: false,
    note: isError ? "No estimate at today's traffic." : "Estimating…",
  };
}
