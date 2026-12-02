"use client";
// The agent's yells in the session trace. A yell's row carries a faint wash
// and a rail in its colour (amber for a yell, rose for a superyell, an
// earlier release's record that marks no later call). The guardrails bar steps through the page's yells.

import {
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Megaphone,
  MessageCircle,
  ShieldOff,
} from "lucide-react";
import type { ReactNode } from "react";
import { GuardrailTerm } from "@/app/consults/logs/_parts/guardrail-terms";
import { useYellInvestigation } from "@/app/openappa/_parts/use-yell-investigation";
import { yellHref } from "@/app/openappa/_parts/yell-row";
import Link from "@/components/link";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useOpenAppaYellArchive } from "@/lib/openappa-yells.query";
import { formatDate } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import type { TraceYell } from "./guardrails";
import { OverviewSection } from "./overview-parts";

/** "Yell" or "Superyell", beside the yell call's name. */
export function YellChip({ yell }: { yell: TraceYell }) {
  const Icon = yell.superyell ? ShieldOff : Megaphone;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded-sm px-1 text-[10px] leading-4 font-medium",
        toneOf(yell).chip,
      )}
    >
      <Icon className="size-2.5" aria-hidden="true" />
      {yell.superyell ? "Superyell" : "Yell"}
    </span>
  );
}

/** A yell's own row marks, drawn over its `<li>`: a wash and a rail. */
export function YellRowMarks({
  yell,
  hasGutter,
  selected,
}: {
  /** The yell this row's call sent. */
  yell: TraceYell;
  hasGutter: boolean;
  selected: boolean;
}) {
  const tone = toneOf(yell);
  return (
    <span
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute inset-y-0 right-0",
        tone.wash,
      )}
      // Past the 8px gutter; the rail steps aside for the selection edge.
      style={{ left: hasGutter ? 8 : 0 }}
    >
      <span
        className={cn("absolute inset-y-0 w-0.5", tone.rail)}
        style={{ left: selected ? 2 : 0 }}
      />
    </span>
  );
}

/** "‹ 1/2 yells | 1 super ›": steps through the page's yells, selecting each call. */
export function YellStepper({
  yells,
  selectedKey,
  onSelect,
}: {
  /** The page's yells whose calls are on it, oldest first. */
  yells: TraceYell[];
  selectedKey: string | null;
  onSelect: (yell: TraceYell) => void;
}) {
  const active = yells.findIndex((yell) => yell.toolCallKey === selectedKey);
  const supers = yells.filter((yell) => yell.superyell).length;
  const plain = yells.length - supers;
  const current = active >= 0 ? yells[active] : null;
  const step = (delta: number) => {
    const from = active < 0 ? (delta > 0 ? -1 : 0) : active;
    onSelect(yells[(from + delta + yells.length) % yells.length]);
  };
  const dot = current
    ? toneOf(current).dot
    : supers > 0
      ? TONES.super.dot
      : TONES.yell.dot;
  const counts = `${plain} ${plain === 1 ? "yell" : "yells"}${supers > 0 ? `, ${supers} ${supers === 1 ? "superyell" : "superyells"}` : ""}`;

  return (
    <span className="inline-flex h-7 shrink-0 items-stretch overflow-hidden rounded-md border bg-card text-foreground/85 lg:h-6">
      <UnstyledButton
        aria-label="Previous yell"
        onClick={() => step(-1)}
        className={ARROW}
      >
        <ChevronLeft className="size-3.5" aria-hidden="true" />
      </UnstyledButton>
      <Tooltip>
        <TooltipTrigger asChild>
          <UnstyledButton
            onClick={() => onSelect(yells[Math.max(0, active)])}
            aria-label={`${counts}${current ? `; ${active + 1} of ${yells.length} selected` : ""}. Select its call.`}
            className="inline-flex cursor-pointer items-center gap-1 border-x px-1.5 font-medium whitespace-nowrap tabular-nums outline-none transition-colors hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset"
          >
            <span
              aria-hidden="true"
              className={cn("size-1.5 shrink-0 rounded-full", dot)}
            />
            <span aria-hidden="true">
              {current ? (
                <>
                  <span className={cn(current.superyell && TONES.super.text)}>
                    {active + 1}
                  </span>
                  <span className="text-muted-foreground">/{yells.length}</span>
                </>
              ) : (
                yells.length
              )}{" "}
              <span className="max-sm:hidden">
                {yells.length === 1 ? "yell" : "yells"}
              </span>
            </span>
            {supers > 0 ? (
              <span
                aria-hidden="true"
                className={cn(
                  "inline-flex items-center gap-0.5 border-l pl-1.5",
                  TONES.super.text,
                )}
              >
                <ShieldOff className="size-3" aria-hidden="true" />
                {supers}
                <span className="max-lg:hidden"> super</span>
              </span>
            ) : null}
          </UnstyledButton>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="start" className="max-w-xs">
          <ol className="space-y-1">
            {yells.map((yell, index) => (
              <li
                key={yell.key}
                className={cn(index === active ? "font-medium" : "opacity-80")}
              >
                <span className="tabular-nums">
                  {index + 1}. {yell.superyell ? "Superyell" : "Yell"} ·{" "}
                  {clock(yell.at)}
                </span>
                <span className="block truncate opacity-70">
                  {yell.message}
                </span>
              </li>
            ))}
          </ol>
        </TooltipContent>
      </Tooltip>
      <UnstyledButton
        aria-label="Next yell"
        onClick={() => step(1)}
        className={ARROW}
      >
        <ChevronRight className="size-3.5" aria-hidden="true" />
      </UnstyledButton>
    </span>
  );
}

/** The yell a selected call sent: its message, status and where to follow up. */
export function YellDetails({ yell }: { yell: TraceYell }) {
  const tone = toneOf(yell);
  const Icon = yell.superyell ? ShieldOff : Megaphone;
  return (
    <OverviewSection>
      <div className="flex items-center gap-1.5 text-xs whitespace-nowrap">
        <Icon
          className={cn("size-3.5 shrink-0", tone.text)}
          aria-hidden="true"
        />
        {yell.superyell ? (
          <GuardrailTerm
            label="Superyell"
            explanation={SUPERYELL_EXPLANATION}
            className={cn("shrink-0 font-medium", tone.text)}
          />
        ) : (
          <span className={cn("shrink-0 font-medium", tone.text)}>Yell</span>
        )}
        {yell.superyell ? null : (
          <span className="min-w-0 truncate text-muted-foreground">
            · feedback to admins
          </span>
        )}
        {/* The time doubles as the permalink to the yell's own page. */}
        <Link
          href={yellHref(yell.id)}
          aria-label={`Open yell from ${clock(yell.at)}`}
          className="ml-auto shrink-0 rounded-sm text-[11px] text-muted-foreground tabular-nums underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          <time dateTime={new Date(yell.at).toISOString()}>
            {clock(yell.at)}
          </time>
        </Link>
      </div>
      <blockquote className="mt-2 rounded-md border bg-muted/40 px-2.5 py-2 text-xs leading-[18px] break-words whitespace-pre-wrap text-foreground/90">
        {yell.message}
      </blockquote>
      <dl className="mt-2 grid grid-cols-2 divide-x overflow-hidden rounded-md border text-[11px]">
        <Fact label="Status">
          {yell.resolvedAt ? (
            <span
              className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300"
              title={`Resolved ${formatDate({ date: yell.resolvedAt })}`}
            >
              <Check className="size-3" aria-hidden="true" />
              Resolved
            </span>
          ) : (
            <span className="inline-flex items-center gap-1">
              <span
                aria-hidden="true"
                className={cn("size-1.5 rounded-full", tone.dot)}
              />
              Open
            </span>
          )}
        </Fact>
        <Fact label="Report">
          {yell.hasArchive ? (
            <DownloadReport yellId={yell.id} />
          ) : (
            <span className="text-muted-foreground">None</span>
          )}
        </Fact>
      </dl>
      <InvestigateLink yell={yell} />
    </OverviewSection>
  );
}

// ============================================================================
// Internal helpers
// ============================================================================

/** Downloads the yell's diagnostic report (a gzipped JSON archive). */
function DownloadReport({ yellId }: { yellId: string }) {
  const archive = useOpenAppaYellArchive();
  return (
    <UnstyledButton
      onClick={() => archive.mutate({ id: yellId, download: true })}
      disabled={archive.isPending}
      className="inline-flex cursor-pointer items-center gap-0.5 rounded-sm text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-default disabled:opacity-60"
    >
      <Download className="size-3" aria-hidden="true" />
      Download
      <span className="sr-only"> report</span>
    </UnstyledButton>
  );
}

/** Investigates the yell in chat, as the Guardrails log does. */
function InvestigateLink({ yell }: { yell: TraceYell }) {
  const investigation = useYellInvestigation(yell);
  const { data: allowed } = useHasPermissions(investigation.permissions);
  if (!allowed) return null;
  const hintId = `yell-investigate-${yell.id}`;
  return (
    <div className="mt-2.5 border-t pt-2">
      <UnstyledButton
        onClick={investigation.launch}
        disabled={investigation.disabled}
        aria-describedby={hintId}
        className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-xs font-medium text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-default disabled:opacity-60"
      >
        <MessageCircle className="size-3.5" aria-hidden="true" />
        {investigation.label}
      </UnstyledButton>
      <p
        id={hintId}
        className="mt-0.5 text-[11px] leading-4 text-muted-foreground"
      >
        {yell.conversationId
          ? "Picks up the chat already looking into this yell."
          : "Opens a chat with the guardrails policy agent. It reads this report, explains why the agent got stuck, and can fix the policy or mark the yell resolved."}
      </p>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 px-2 py-1.5">
      <dt className="text-[10px] text-muted-foreground">{label}</dt>
      <dd className="truncate font-medium">{children}</dd>
    </div>
  );
}

function toneOf(yell: TraceYell) {
  return yell.superyell ? TONES.super : TONES.yell;
}

function clock(ms: number) {
  return formatDate({
    date: new Date(ms).toISOString(),
    dateFormat: "HH:mm:ss",
  });
}

const SUPERYELL_EXPLANATION =
  "A yell sent while an earlier release's break the glass setting was on. In that release it also turned guardrails off for the session; calls are checked now.";

const ARROW =
  "flex w-7 shrink-0 cursor-pointer items-center justify-center outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset lg:w-6";

const TONES = {
  yell: {
    chip: "bg-amber-500/12 text-amber-800 dark:bg-amber-400/12 dark:text-amber-300",
    wash: "bg-amber-500/[0.05] dark:bg-amber-400/[0.05]",
    rail: "bg-amber-500/80 dark:bg-amber-400/70",
    dot: "bg-amber-500 dark:bg-amber-400",
    text: "text-amber-700 dark:text-amber-300",
  },
  super: {
    chip: "bg-rose-500/12 text-rose-700 dark:bg-rose-400/15 dark:text-rose-300",
    wash: "bg-rose-500/[0.06] dark:bg-rose-400/[0.07]",
    rail: "bg-rose-600 dark:bg-rose-400",
    dot: "bg-rose-600 dark:bg-rose-400",
    text: "text-rose-700 dark:text-rose-300",
  },
};
