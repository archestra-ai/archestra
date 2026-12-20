"use client";

import { Hourglass } from "lucide-react";
import { describeFitError } from "@/app/llm/auto-routing/_parts/plan-document";
import {
  coldStartProgress,
  coldStartState,
} from "@/app/llm/auto-routing/_parts/router-status";
import { isAutoRoutingSetUp } from "@/app/llm/auto-routing/_parts/setup-cards";
import { Notice } from "@/components/kit/notice";
import { Progress } from "@/components/kit/progress";
import {
  type AutoRouter,
  useAutoRoutingBackfill,
} from "@/lib/auto-routing.query";
import { ScoreOfferAction } from "./past-sessions";

/**
 * What stands between a set-up router and routing, above its sections: a
 * failed fit, or the wait for a first plan.
 */
export function StateNotices({
  settings,
  canUpdate,
  onScore,
}: {
  settings: AutoRouter;
  canUpdate: boolean;
  /** Opens the scoring dialog, which the page owns. */
  onScore: () => void;
}) {
  // What setup still needs is the Complete setup section's.
  if (!isAutoRoutingSetUp(settings)) return null;
  const { activePlan, lastFitError } = settings.status;
  if (lastFitError) {
    const fitError = describeFitError(lastFitError);
    return (
      <Notice tone="error" title="Last fit failed">
        {fitError.message}
        {fitError.code && (
          <span className="ml-1 font-mono">({fitError.code})</span>
        )}
      </Notice>
    );
  }
  if (activePlan) return null;
  const state = coldStartState(settings.status.coldStart);
  return (
    <Notice
      tone="info"
      icon={<Hourglass aria-hidden />}
      title={COLD_START_TITLES[state]}
      action={
        canUpdate &&
        settings.readsPastSessions && <ScoreOfferAction onScore={onScore} />
      }
    >
      <ColdStartText settings={settings} state={state} />
    </Notice>
  );
}

// ===== Internal =====

const COLD_START_TITLES: Record<ReturnType<typeof coldStartState>, string> = {
  waiting: "Waiting for traffic",
  learning: "Learning from sessions",
  building: "Building the plan",
};

function ColdStartText({
  settings,
  state,
}: {
  settings: AutoRouter;
  state: ReturnType<typeof coldStartState>;
}) {
  const { data } = useAutoRoutingBackfill();
  const { coldStart } = settings.status;
  switch (state) {
    case "waiting": {
      const offer = data?.scoreOffer;
      const pastCanStart =
        settings.readsPastSessions &&
        !!offer &&
        offer.usableSessions >= data.pastSessionsNeeded;
      return (
        <span>
          No sessions yet. The router learns from requests sent to{" "}
          <span className="font-mono">{settings.name}</span>
          {pastCanStart && (
            <span>, and from past sessions once they are scored</span>
          )}
          . Until then, sessions use the normal model.
        </span>
      );
    }
    case "learning":
      return (
        <div className="flex flex-col gap-2">
          <span>{coldStartProgress(coldStart)}</span>
          <Progress
            aria-label="Sessions toward the first plan"
            value={coldStart.sessions}
            max={coldStart.required}
          />
          <span>
            A session counts once it has been idle for a day. Until the plan is
            set, sessions use the normal model.
          </span>
        </div>
      );
    case "building":
      return (
        <span>
          Enough sessions are counted; the first plan is built at the next fit.
          Until then, sessions use the normal model.
        </span>
      );
  }
}
