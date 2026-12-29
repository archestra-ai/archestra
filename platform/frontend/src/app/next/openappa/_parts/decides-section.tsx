"use client";

import { ArrowRight, ExternalLink } from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";
import { openAppaUrl } from "@/app/openappa/_parts/overview-setup-cards";
import { RULE_BUCKETS } from "@/app/openappa/_parts/rule-coverage-bar";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { HelpTip } from "@/components/kit/help-tip";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { RowList } from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { ShareBar } from "@/components/kit/share-bar";
import { Skeleton } from "@/components/kit/skeleton";
import Link from "@/components/link";
import {
  type CoverageSummary,
  useCoverageSummary,
} from "@/lib/openappa-coverage.query";
import { type Remedy, useRemedies } from "@/lib/openappa-remedies.query";
import { useTrustAudience } from "@/lib/openappa-trust-audience.query";
import { ChatButton } from "./chat-button";
import { GUARDRAILS_HREF } from "./guardrails-page";
import { RemediesDialog, type RemedyFilter } from "./remedies-dialog";

type Totals = CoverageSummary["totals"];

/**
 * How the policy decides, in one card: the labels a session's data sets,
 * how many tools a rule annotates, and what can unblock a blocked call.
 */
export function DecidesSection() {
  return (
    <Section
      title="How your policy decides"
      aside={
        <span className="ml-auto flex items-center gap-1">
          <Button asChild variant="ghost">
            <a
              href={openAppaUrl("/how-it-works")}
              target="_blank"
              rel="noreferrer"
            >
              <span>How it works</span>
              <ExternalLink aria-hidden />
            </a>
          </Button>
          <Button asChild variant="ghost">
            <Link href={`${GUARDRAILS_HREF}/policy`}>View policy</Link>
          </Button>
        </span>
      }
    >
      <RowList>
        <LabelRows />
        <CoverageRow />
        <RemedyRows />
      </RowList>
    </Section>
  );
}

// ===

/** A fact in the card: its name (with what it means on hover), then its value. */
function FactRow({
  label,
  hint,
  children,
  trailing,
}: {
  label: string;
  hint: string;
  children: ReactNode;
  trailing?: ReactNode;
}) {
  return (
    <div className="flex min-h-14 items-center gap-3 px-4 py-3">
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <p className="flex items-center gap-1 text-sm font-medium text-strong">
          <span>{label}</span>
          <HelpTip topic={label}>{hint}</HelpTip>
        </p>
        <div className="min-w-0 text-sm text-muted-foreground">{children}</div>
      </div>
      {trailing && (
        <div className="flex shrink-0 items-center gap-2">{trailing}</div>
      )}
    </div>
  );
}

/** The built-in audiences, widest first: each sits inside the one before. */
const AUDIENCE_ORDER = ["public", "internal", "self"];

function LabelRows() {
  const view = useTrustAudience();
  if (view.isLoadingError)
    return (
      <div className="p-4">
        <LoadError
          variant="inline"
          title="Couldn't load trust and audience"
          error={view.error}
          onRetry={() => void view.refetch()}
        />
      </div>
    );
  if (!view.data)
    return (
      <div className="p-4">
        <Skeleton className="h-16 w-full" />
      </div>
    );
  const audiences = view.data.audiences;
  return (
    <>
      <FactRow
        label="Trust"
        hint="Reading data can only lower trust. Text written by an outsider, such as a web page, lowers it, and it never rises again in the session."
      >
        {/* Most trusted first, so the chain reads the way trust falls. */}
        <Chain
          levels={[...view.data.trust].reverse()}
          tone={(index, count) =>
            index === 0
              ? "success"
              : index === count - 1
                ? "destructive"
                : "muted"
          }
        />
      </FactRow>
      <FactRow
        label="Audience"
        hint="Reading something private narrows who may see the result, and so where the agent can send it. It never widens again on its own."
      >
        <Chain
          levels={AUDIENCE_ORDER.filter((name) =>
            audiences.some((level) => level.name === name),
          )}
          tone={() => "muted"}
        />
      </FactRow>
    </>
  );
}

/** Levels as chips joined by arrows, in the order a label moves through them. */
function Chain({
  levels,
  tone,
}: {
  levels: string[];
  tone: (index: number, count: number) => "success" | "destructive" | "muted";
}) {
  return (
    <span className="flex flex-wrap items-center gap-2">
      {levels.map((name, index) => (
        <Fragment key={name}>
          {index > 0 && (
            <ArrowRight
              aria-hidden
              className="size-3.5 text-muted-foreground"
            />
          )}
          <Chip tone={tone(index, levels.length)} className="font-mono">
            {name}
          </Chip>
        </Fragment>
      ))}
    </span>
  );
}

function CoverageRow() {
  const summary = useCoverageSummary();
  const totals = summary.data?.totals;
  const label = "Tool coverage";
  const hint =
    "A rule says which label a tool needs. Tools without one always run.";
  if (summary.isLoadingError)
    return (
      <div className="p-4">
        <LoadError
          variant="inline"
          title="Couldn't load tool coverage"
          error={summary.error}
          onRetry={() => void summary.refetch()}
        />
      </div>
    );
  if (!totals)
    return (
      <div className="p-4">
        <Skeleton className="h-12 w-full" />
      </div>
    );
  if (totals.tools === 0)
    return (
      <FactRow label={label} hint={hint}>
        No MCP server tools yet.
      </FactRow>
    );
  const covered = totals.root + totals.battery + totals.catchAll;
  const caption = compositionCaption(summary.data?.composition);
  const warning = coverageWarning(totals);
  return (
    <FactRow label={label} hint={hint}>
      <div className="flex flex-col gap-3">
        <p>
          <span className="font-medium text-strong tabular-nums">{`${share(covered, totals.tools)}%`}</span>
          {` of ${toolCount(totals.tools)} have a rule`}
        </p>
        <ShareBar
          rows={[
            {
              name: "Tools",
              shares: RULE_BUCKETS.map((bucket) => bucket.count(totals)),
            },
          ]}
          series={RULE_BUCKETS.map((bucket) => ({
            key: bucket.key,
            label: bucket.label,
            color: bucket.color,
          }))}
          legend={(index) => {
            const bucket = RULE_BUCKETS[index];
            return (
              <span title={bucket.description}>
                {`${bucket.label} ${bucket.count(totals).toLocaleString()}`}
              </span>
            );
          }}
        />
        {caption && (
          <p className="text-xs" data-testid="coverage-composition-caption">
            {caption}
          </p>
        )}
        {warning && (
          <Notice
            tone={warning.tone}
            title={warning.title}
            action={
              <ChatButton
                subject={{ kind: "prompt", promptKey: "improveCoverage" }}
              >
                Fix in chat
              </ChatButton>
            }
          >
            {warning.text}
          </Notice>
        )}
      </div>
    </FactRow>
  );
}

function RemedyRows() {
  const view = useRemedies();
  const [open, setOpen] = useState<RemedyFilter | null>(null);
  const hint =
    "A blocked call can be unblocked: an authority approves it, or a sanitizer cleans the data. Otherwise it stays blocked.";
  if (view.isLoadingError)
    return (
      <div className="p-4">
        <LoadError
          variant="inline"
          title="Couldn't load authorities and sanitizers"
          error={view.error}
          onRetry={() => void view.refetch()}
        />
      </div>
    );
  if (!view.data)
    return (
      <div className="p-4">
        <Skeleton className="h-12 w-full" />
      </div>
    );
  return (
    <>
      <RemedyRow
        label="Authorities"
        hint={hint}
        remedies={view.data.authorities}
        one="authority approves a blocked call"
        many="authorities approve a blocked call"
        empty="Nobody can approve a blocked call"
        onOpen={() => setOpen("authority")}
      />
      <RemedyRow
        label="Sanitizers"
        hint={hint}
        remedies={view.data.sanitizers}
        one="sanitizer cleans data so the call can go through"
        many="sanitizers clean data so the call can go through"
        empty="Nothing cleans data"
        onOpen={() => setOpen("sanitizer")}
      />
      <RemediesDialog
        view={view.data}
        filter={open}
        onClose={() => setOpen(null)}
      />
    </>
  );
}

function RemedyRow({
  label,
  hint,
  remedies,
  one,
  many,
  empty,
  onOpen,
}: {
  label: string;
  hint: string;
  remedies: Remedy[];
  one: string;
  many: string;
  empty: string;
  onOpen: () => void;
}) {
  const count = remedies.length;
  return (
    <FactRow
      label={label}
      hint={hint}
      trailing={
        count > 0 && (
          <Button type="button" onClick={onOpen}>
            View
          </Button>
        )
      }
    >
      {count === 0 ? empty : `${count} ${count === 1 ? one : many}`}
    </FactRow>
  );
}

// ===

const share = (count: number, of: number) => Math.round((count / of) * 100);

const toolCount = (count: number) =>
  `${count.toLocaleString()} ${count === 1 ? "tool" : "tools"}`;

/** Tools no specific rule judges, as a warning with a way into the chat. */
function coverageWarning(totals: Totals) {
  if (totals.tools === 0) return null;
  if (totals.notCovered > 0)
    return {
      tone: "error" as const,
      title: "Unchecked tools",
      text: `${toolCount(totals.notCovered)} ${totals.notCovered === 1 ? "has" : "have"} no rule and always ${totals.notCovered === 1 ? "runs" : "run"}. Create rules for limits on what each tool can do.`,
    };
  if (totals.catchAll * 2 >= totals.tools)
    return {
      tone: "warning" as const,
      title: "Few specific rules",
      text: `${toolCount(totals.catchAll)} ${totals.catchAll === 1 ? "uses" : "use"} the wildcard fallback. Create specific rules for precise control over each tool.`,
    };
  return null;
}

/** Which composition the coverage describes, when it is not the latest revision's. */
function compositionCaption(
  composition: CoverageSummary["composition"] | undefined,
): string | null {
  if (!composition || composition.kind === "current") return null;
  if (composition.kind === "root_only")
    return "Nothing is enforced: the policy could not be composed and no composition opened before it.";
  const { servedRootRevision: served, refusedRootRevision: refused } =
    composition;
  const showing =
    served === null
      ? "Showing the earlier composition the runtime still enforces"
      : served === refused
        ? `Showing the earlier composition of revision ${served} the runtime still enforces`
        : `Showing revision ${served}, which the runtime still enforces`;
  const attempt =
    refused === null ? "the latest revision" : `revision ${refused}`;
  const differ = composition.rulesMayDiffer
    ? " The rules counted are the current text's and may differ from what runs."
    : "";
  return `${showing}; ${attempt} was refused.${differ}`;
}
