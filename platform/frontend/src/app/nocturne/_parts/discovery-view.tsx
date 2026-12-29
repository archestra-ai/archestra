"use client";

import type { NocturneLocalDiscoveries } from "@archestra/shared/nocturne";
import { format } from "date-fns/format";
import { isValid } from "date-fns/isValid";
import { parseISO } from "date-fns/parseISO";
import {
  Check,
  CircleCheck,
  FileText,
  Lightbulb,
  type LucideIcon,
  SearchCode,
} from "lucide-react";
import { useEffect, useState } from "react";
import Link from "@/components/link";
import { NocturneSpinningIcon } from "@/components/nocturne-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils/tailwind";
import styles from "./discovery-view.module.css";
import { isRunActive, useNocturneLocalDiscoveries } from "./nocturne.query";
import {
  CHANGE_KIND_LABELS,
  countLabel,
  DISCOVERY_STEPS,
  type DiscoveryStep,
  discoveryActivity,
  discoveryProgress,
  discoveryStepIndex,
  INSIGHT_KIND_LABELS,
  SCOPE_LABELS,
} from "./nocturne.utils";
import type { FirstRun } from "./use-first-run";
import { useRevealCount } from "./use-reveal-count";

/**
 * The local app's page while the person's first run goes: what it is doing,
 * how far it is, and what it has found so far, problems, then insights, then
 * proposals, each card popping in as it is found. Proposals open before the
 * run ends.
 */
export function DiscoveryView({
  firstRun,
}: {
  firstRun: Exclude<FirstRun, { kind: "failed" }>;
}) {
  const run = firstRun.kind === "starting" ? undefined : firstRun.run;
  const active = run ? isRunActive(run) : false;
  const discoveries = useNocturneLocalDiscoveries({ runId: run?.id, active });
  const found = discoveries.data ?? NOTHING_YET;
  const step = discoveryStepIndex(run);
  const seconds = useSecondsInStage(run?.stage ?? null, active);
  const progress = discoveryProgress(run, seconds);
  const done = firstRun.kind === "done";

  return (
    <div
      className={cn(
        "-mx-2 flex flex-col gap-6 rounded-xl p-2 sm:p-4",
        styles.grid,
      )}
    >
      <div className="flex flex-wrap items-start gap-3">
        {done ? (
          <CircleCheck className="mt-0.5 size-6 shrink-0 text-primary" />
        ) : (
          <NocturneSpinningIcon className="mt-0.5 size-6 shrink-0 text-primary" />
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="text-lg font-semibold">
            {done
              ? "Your first look is ready"
              : "Reading your Claude Code sessions"}
          </h2>
          <p className="text-sm text-muted-foreground" aria-live="polite">
            {done ? doneLine(found.proposals.length) : discoveryActivity(run)}
          </p>
        </div>
        {firstRun.kind === "done" ? (
          <Button size="sm" onClick={firstRun.dismiss}>
            Show proposals
          </Button>
        ) : null}
      </div>

      <Stepper step={step} />
      <Meter progress={progress} />

      <Stack finds={findsOf(found)} step={step} done={done} />
      <Tally found={found} step={step} />
    </div>
  );
}

// === internal ===

const NOTHING_YET: NocturneLocalDiscoveries = {
  problems: [],
  insights: [],
  proposals: [],
};

type LaneState = "done" | "active" | "waiting";

const LANES: Record<
  DiscoveryStep,
  {
    title: string;
    /** One of them, as a card names it. */
    one: string;
    stepLabel: string;
    icon: LucideIcon;
    placeholder: Record<LaneState, string>;
  }
> = {
  problems: {
    title: "Problems",
    one: "Problem",
    stepLabel: "Find problems",
    icon: SearchCode,
    placeholder: {
      waiting: "Problems from your sessions show up here.",
      active: "Reading the first sessions…",
      done: "No problems found.",
    },
  },
  insights: {
    title: "Insights",
    one: "Insight",
    stepLabel: "Group into insights",
    icon: Lightbulb,
    placeholder: {
      waiting: "Problems that repeat are grouped here.",
      active: "Grouping what repeats…",
      done: "Nothing repeated often enough yet.",
    },
  },
  proposals: {
    title: "Proposals",
    one: "Proposal",
    stepLabel: "Write proposals",
    icon: FileText,
    placeholder: {
      waiting: "Proposals come from the insights.",
      active: "Writing the first proposals…",
      done: "No proposals this time.",
    },
  },
};

function laneState(index: number, step: number): LaneState {
  if (index < step) return "done";
  return index === step ? "active" : "waiting";
}

function doneLine(proposals: number): string {
  return proposals === 0
    ? "No proposals this time. What it found is in Insights and Records."
    : `It found ${countLabel(proposals, "proposal", "proposals")}.`;
}

/** A session day as "3 Dec"; as it came when it is not a date. */
function dayLabel(day: string): string {
  const date = parseISO(day);
  return isValid(date) ? format(date, "d MMM") : day;
}

function Stepper({ step }: { step: number }) {
  return (
    <ol className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
      {DISCOVERY_STEPS.map((id, index) => {
        const state = laneState(index, step);
        return (
          <li
            key={id}
            className="flex items-center gap-2"
            aria-current={state === "active" ? "step" : undefined}
          >
            {index > 0 && (
              <span
                aria-hidden
                className={cn(
                  "h-px w-6 sm:w-10",
                  state === "waiting" ? "bg-border" : "bg-primary/60",
                )}
              />
            )}
            <span
              className={cn(
                "flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-medium",
                state === "done" &&
                  "border-primary bg-primary text-primary-foreground",
                state === "active" &&
                  "border-primary bg-primary/10 text-primary",
                state === "waiting" && "text-muted-foreground",
              )}
            >
              {state === "done" ? (
                <Check className="size-3.5" aria-label="Done" />
              ) : (
                <span>{index + 1}</span>
              )}
            </span>
            <span
              className={cn(
                state === "active"
                  ? "font-medium text-foreground"
                  : "text-muted-foreground",
              )}
            >
              {LANES[id].stepLabel}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function Meter({ progress }: { progress: number }) {
  const value = Math.round(progress);
  return (
    <div
      role="progressbar"
      aria-label="Progress"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
      className="h-1 w-full overflow-hidden rounded-full bg-muted"
    >
      <div
        className={cn("h-full rounded-full bg-primary", styles.fill)}
        style={{ width: `${Math.max(progress, 1.5)}%` }}
      />
    </div>
  );
}

/** One thing the run found, as the stack shows it. */
type Find = {
  key: string;
  step: DiscoveryStep;
  text: string;
  meta: string;
  href?: string;
};

/** Problems, then insights, then proposals: the order the run finds them in. */
function findsOf(found: NocturneLocalDiscoveries): Find[] {
  return [
    ...found.problems.map((problem) => ({
      key: `problem:${problem.recordId}:${problem.entryId}`,
      step: "problems" as const,
      text: problem.what,
      meta: `${problem.project} · ${dayLabel(problem.day)}`,
    })),
    ...found.insights.map((insight) => ({
      key: `insight:${insight.id}`,
      step: "insights" as const,
      text: insight.what,
      meta: `${INSIGHT_KIND_LABELS[insight.kind]} · Seen ${countLabel(insight.entries, "time", "times")}`,
    })),
    ...found.proposals.map((proposal) => ({
      key: `proposal:${proposal.id}`,
      step: "proposals" as const,
      text: proposal.rationale || proposal.target,
      meta: `${CHANGE_KIND_LABELS[proposal.changeKind]} · ${SCOPE_LABELS[proposal.scope]} · ${proposal.target}`,
      href: `/nocturne/proposals/${proposal.id}`,
    })),
  ];
}

/** The cards the stack keeps: the one on top and those that peek behind it. */
const STACK_DEPTH = 3;

/**
 * What the run found, as one stack of cards: the newest one shown on top,
 * held long enough to read, the ones before it sinking back behind it.
 */
function Stack({
  finds,
  step,
  done,
}: {
  finds: Find[];
  step: number;
  done: boolean;
}) {
  const shown = useRevealCount(finds.length);
  // One more than it keeps: the card leaving fades out instead of vanishing.
  const cards = finds
    .slice(0, shown)
    .slice(-(STACK_DEPTH + 1))
    .reverse();
  const current = DISCOVERY_STEPS[Math.min(step, DISCOVERY_STEPS.length - 1)];
  return (
    <section aria-label="Found so far" className="mx-auto w-full max-w-xl pt-6">
      {cards.length === 0 ? (
        <p className="rounded-xl border border-dashed bg-background/60 p-5 text-sm text-muted-foreground">
          {LANES[current].placeholder[done ? "done" : "active"]}
        </p>
      ) : (
        <ul className="grid">
          {cards.map((find, depth) => (
            <StackCard key={find.key} find={find} depth={depth} />
          ))}
        </ul>
      )}
    </section>
  );
}

function StackCard({ find, depth }: { find: Find; depth: number }) {
  const { one, icon: Icon } = LANES[find.step];
  const top = depth === 0;
  const body = (
    <>
      <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <Icon className="size-3.5" />
        {one}
      </p>
      <p className="mt-2 line-clamp-4 text-base text-pretty">{find.text}</p>
      <p className="mt-2 truncate text-xs text-muted-foreground">{find.meta}</p>
    </>
  );
  const card = "block min-h-36 rounded-xl border bg-card p-4 shadow-sm";
  return (
    <li
      aria-hidden={!top}
      className={cn("[grid-area:1/1]", styles.stacked)}
      style={{
        zIndex: STACK_DEPTH + 1 - depth,
        transform: `translateY(${-depth * 12}px) scale(${1 - depth * 0.04})`,
        opacity: depth >= STACK_DEPTH ? 0 : 1 - depth * 0.3,
      }}
    >
      <div className={styles.enter}>
        {find.href && top ? (
          <Link
            href={find.href}
            className={cn(card, "transition-colors hover:bg-accent/50")}
          >
            {body}
          </Link>
        ) : (
          <div className={card}>{body}</div>
        )}
      </div>
    </li>
  );
}

/** How many of each the run has found, the step it is on picked out. */
function Tally({
  found,
  step,
}: {
  found: NocturneLocalDiscoveries;
  step: number;
}) {
  const counts: Record<DiscoveryStep, number> = {
    problems: found.problems.length,
    insights: found.insights.length,
    proposals: found.proposals.length,
  };
  return (
    <ul className="flex flex-wrap justify-center gap-x-6 gap-y-2 text-sm">
      {DISCOVERY_STEPS.map((id, index) => {
        const { title, icon: Icon } = LANES[id];
        return (
          <li
            key={id}
            className={cn(
              "flex items-center gap-1.5 transition-colors duration-700",
              laneState(index, step) === "waiting"
                ? "text-muted-foreground/60"
                : "text-muted-foreground",
              laneState(index, step) === "active" && "text-foreground",
            )}
          >
            <Icon className="size-4" />
            <span className="tabular-nums">{counts[id]}</span>
            <span>{title.toLowerCase()}</span>
          </li>
        );
      })}
    </ul>
  );
}
/**
 * Seconds since the run entered `stage`, counted while it goes, for a
 * meter that keeps moving through steps that do not say how far they are.
 */
function useSecondsInStage(stage: string | null, ticking: boolean): number {
  const [entered, setEntered] = useState<{
    stage: string | null;
    at: number;
  } | null>(null);
  const [now, setNow] = useState(0);
  useEffect(() => {
    const at = Date.now();
    setEntered({ stage, at });
    setNow(at);
  }, [stage]);
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [ticking]);
  return entered && entered.stage === stage
    ? Math.max(0, (now - entered.at) / 1_000)
    : 0;
}
