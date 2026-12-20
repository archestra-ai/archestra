"use client";

import { Hourglass } from "lucide-react";
import { describeFitError } from "@/app/llm/auto-routing/_parts/plan-document";
import {
  coldStartProgress,
  coldStartState,
} from "@/app/llm/auto-routing/_parts/router-status";
import { isAutoRoutingSetUp } from "@/app/llm/auto-routing/_parts/setup-cards";
import { TIER_NAMES } from "@/app/llm/auto-routing/_parts/tiers";
import { Button } from "@/components/kit/button";
import { Notice } from "@/components/kit/notice";
import { Progress } from "@/components/kit/progress";
import Link from "@/components/link";
import {
  type AutoRouter,
  useAutoRoutingBackfill,
} from "@/lib/auto-routing.query";
import { AddJevKeyButton, ScoreOfferAction } from "./past-sessions";

/**
 * What stands between the router and routing, above its sections: what setup
 * still needs, a failed fit, or the wait for a first plan.
 */
export function StateNotices({
  settings,
  canUpdate,
  onChooseModels,
  onScore,
}: {
  settings: AutoRouter;
  canUpdate: boolean;
  /** Opens the Models editor. */
  onChooseModels: () => void;
  /** Opens the scoring dialog, which the page owns. */
  onScore: () => void;
}) {
  if (!isAutoRoutingSetUp(settings)) {
    return (
      <SetupNotices
        settings={settings}
        canUpdate={canUpdate}
        onChooseModels={onChooseModels}
      />
    );
  }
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

/** The three things a router needs before it routes, each that is missing. */
function SetupNotices({
  settings,
  canUpdate,
  onChooseModels,
}: {
  settings: AutoRouter;
  canUpdate: boolean;
  onChooseModels: () => void;
}) {
  const set = TIER_NAMES.filter((tier) => settings.tiers[tier] !== null);
  return (
    <div className="flex flex-col gap-3">
      {settings.status.scorer !== "ready" && (
        <Notice tone="warning" title="Connect Jev" action={<AddJevKeyButton />}>
          Jev reads each session to judge how hard it is. It needs a Jev key
          shared with the whole organization.
        </Notice>
      )}
      {set.length < TIER_NAMES.length && (
        <Notice
          tone="warning"
          title={`Choose models: ${set.length} of 3 set`}
          action={
            canUpdate && (
              <Button type="button" size="sm" onClick={onChooseModels}>
                Choose models
              </Button>
            )
          }
        >
          Each tier needs a model and a key shared with the whole organization.
        </Notice>
      )}
      {!settings.enabled && (
        <Notice
          tone="info"
          title="Auto routing is off"
          action={
            <Button size="sm" asChild>
              <Link href="/settings/llm">Turn it on in Settings</Link>
            </Button>
          }
        >
          No router is offered or answers requests until it is turned on for the
          organization.
        </Notice>
      )}
    </div>
  );
}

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
