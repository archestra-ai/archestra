"use client";

// The session trace's guardrails state: the checks and label history, which
// check is open in the details pane, and the pane that shows it.

import {
  ArrowRight,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  TriangleAlert,
} from "lucide-react";
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toConsultView } from "@/app/consults/logs/_parts/consult-details";
import { CodeBlock } from "@/components/ai-elements/code-block";
import Link from "@/components/link";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useSessionToolCallAskers } from "@/lib/interactions/interaction.query";
import { LLM_LOG_FOCUS_PARAM } from "@/lib/interactions/llm-log-links";
import { useSearchParams } from "@/lib/navigation";
import { useSessionYells } from "@/lib/openappa-yells.query";
import { useSessionConsults } from "@/lib/openappa/external-consults.query";
import { useSessionLabelChanges } from "@/lib/openappa/label-changes.query";
import { cn } from "@/lib/utils/tailwind";
import { ConsultDetails } from "./consult-details";
import {
  audienceTone,
  buildGuardrails,
  DECISION_TONE,
  type GuardrailsData,
  type LabelSegment,
  ROLE_LABEL,
  type TraceConsult,
  trustTone,
  unexplainedCallIds,
} from "./guardrails";
import { OverviewSection } from "./overview-parts";
import { RequestDetails } from "./request-details";
import { RequestWaterfall } from "./request-waterfall";
import type { Timeline } from "./session-timeline";
import { YellDetails } from "./yell-markers";

type GuardrailsState = {
  guardrails: GuardrailsData | null;
  /** The consult open in the details pane, if any. */
  selectedConsultKey: string | null;
  /**
   * Opens a consult in the details pane and selects the tool call it belongs
   * to in the list. Null closes it.
   */
  selectConsult: (key: string | null) => void;
  /** The guardrail records are still loading; they add rows and marks. */
  loading: boolean;
  /** Wraps the page's span selection so picking a span closes a consult. */
  selectSpan: (key: string | null) => void;
  /** Reading earlier requests for a label change's cause failed. */
  askerLookup: { failed: boolean; retry: () => void };
};

const GuardrailsContext = createContext<GuardrailsState | null>(null);

export function GuardrailsProvider({
  timeline,
  pageEndsAt = null,
  sessionId,
  onSelectSpan,
  children,
}: {
  timeline: Timeline | null;
  /**
   * Where this page's ownership ends, epoch ms: the next page's first
   * request's start. Null on the last page.
   */
  pageEndsAt?: number | null;
  /** The LLM session whose guardrail records to read. */
  sessionId: string;
  onSelectSpan: (key: string | null) => void;
  children: ReactNode;
}) {
  // What Guardrails recorded has its own permission, apart from the logs
  // this page needs.
  const { data: canReadGuardrails } = useHasPermissions({
    guardrailsLog: ["read"],
  });
  const enabled = Boolean(useFeature("openappaEnabled") && canReadGuardrails);
  const { data: consults, isLoading: consultsLoading } = useSessionConsults({
    llmSessionId: sessionId,
    enabled,
  });
  const { data: labelChanges, isLoading: labelChangesLoading } =
    useSessionLabelChanges({ llmSessionId: sessionId, enabled });
  const { data: yells, isLoading: yellsLoading } = useSessionYells({
    llmSessionId: sessionId,
    enabled,
  });
  // A label change a client-run tool caused, whose asking request sits on
  // another page: found by the call id its response recorded.
  const offPageCallIds = useMemo(
    () =>
      unexplainedCallIds({
        timeline,
        labelChanges: labelChanges ?? [],
        until: pageEndsAt,
      }),
    [timeline, labelChanges, pageEndsAt],
  );
  const pageStartsAt = useMemo(() => {
    const starts = (timeline?.spans ?? []).flatMap((span) =>
      span.type === "request" ? [new Date(span.row.createdAt).getTime()] : [],
    );
    return starts.length > 0
      ? new Date(Math.min(...starts)).toISOString()
      : null;
  }, [timeline]);
  const askers = useSessionToolCallAskers({
    sessionId,
    callIds: offPageCallIds,
    endDate: pageStartsAt,
  });
  const guardrails = useMemo(
    () =>
      buildGuardrails({
        timeline,
        consults: consults ?? [],
        labelChanges: labelChanges ?? [],
        yells: yells?.data ?? [],
        askedElsewhere: askers.byCallId,
      }),
    [timeline, consults, labelChanges, yells, askers.byCallId],
  );

  const [selectedConsultKey, setSelectedConsultKey] = useState<string | null>(
    null,
  );
  const selectConsult = (key: string | null) => {
    const consult = guardrails?.consults.find((c) => c.key === key);
    if (consult?.toolCallKey) onSelectSpan(consult.toolCallKey);
    setSelectedConsultKey(key);
  };

  // `?consult=<id>` (the consult log's link) opens that check once it loads.
  const searchParams = useSearchParams();
  const linkedConsult = searchParams.get(LLM_LOG_FOCUS_PARAM.consult);
  const appliedLink = useRef<string | null>(null);
  useEffect(() => {
    if (!linkedConsult || appliedLink.current === linkedConsult) return;
    const key = `consult:${linkedConsult}`;
    if (!guardrails?.consults.some((c) => c.key === key)) return;
    appliedLink.current = linkedConsult;
    selectConsult(key);
    revealConsultDetails();
  });

  const state: GuardrailsState = {
    guardrails,
    // Until the earlier requests are read, an off-page cause would point at
    // the wrong row.
    loading:
      consultsLoading || labelChangesLoading || yellsLoading || askers.pending,
    askerLookup: { failed: askers.failed, retry: askers.retry },
    selectedConsultKey,
    selectConsult,
    selectSpan: (key) => {
      setSelectedConsultKey(null);
      onSelectSpan(key);
    },
  };
  return (
    <GuardrailsContext.Provider value={state}>
      {children}
    </GuardrailsContext.Provider>
  );
}

export function useGuardrails(): GuardrailsState {
  const state = useContext(GuardrailsContext);
  if (!state) throw new Error("GuardrailsProvider missing");
  return state;
}

/** The session's request list, with its guardrail checks and label gutter. */
export function TraceWaterfall(
  props: Omit<
    ComponentProps<typeof RequestWaterfall>,
    "guardrails" | "selectedConsultKey" | "onSelectConsult"
  >,
) {
  const {
    guardrails,
    loading,
    selectedConsultKey,
    selectConsult,
    selectSpan,
    askerLookup,
  } = useGuardrails();
  return (
    <RequestWaterfall
      {...props}
      notice={
        askerLookup.failed ? (
          <>
            <div className="border-b px-4 py-2">
              <InlineNotice
                variant="error"
                action={
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={askerLookup.retry}
                  >
                    <span>Retry</span>
                  </Button>
                }
              >
                <TriangleAlert />
                <InlineNoticeText>
                  Couldn't look up which earlier request caused a label change.
                </InlineNoticeText>
              </InlineNotice>
            </div>
            {props.notice}
          </>
        ) : (
          props.notice
        )
      }
      loading={props.loading || loading}
      onSelect={selectSpan}
      guardrails={guardrails}
      selectedConsultKey={selectedConsultKey}
      onSelectConsult={selectConsult}
    />
  );
}

/**
 * The page's details pane, plus guardrails: a selected consult replaces it
 * with the consult's own details, and a selected tool call lists its checks.
 */
export function TraceDetails(props: ComponentProps<typeof RequestDetails>) {
  const { guardrails, selectedConsultKey, selectConsult } = useGuardrails();
  const consult = guardrails?.consults.find(
    (c) => c.key === selectedConsultKey,
  );
  if (consult) {
    return (
      <ConsultDetails
        height={props.height}
        view={toConsultView(consult.record)}
        toolName={consult.toolName}
        when={consult.beforeCall ? "Before the call" : "On the result"}
        verdict={<DecisionLine consult={consult} />}
        onBack={consult.toolCallKey ? () => selectConsult(null) : null}
      />
    );
  }
  return (
    <RequestDetails
      {...props}
      toolCallChecks={(span) => {
        const checks =
          guardrails?.consults.filter((c) => c.toolCallKey === span.key) ?? [];
        const yell = guardrails?.yells.find((y) => y.toolCallKey === span.key);
        const changeIndex =
          guardrails?.labels.findIndex(
            (segment) => segment.cause?.toolCallKey === span.key,
          ) ?? -1;
        const change =
          guardrails && changeIndex > 0
            ? {
                before: guardrails.labels[changeIndex - 1],
                after: guardrails.labels[changeIndex],
              }
            : null;
        return (
          <>
            {yell ? <YellDetails yell={yell} /> : null}
            {change ? (
              <LabelChangeWhy
                before={change.before}
                after={change.after}
                onOpenConsult={selectConsult}
              />
            ) : null}
            {checks.length > 0 ? (
              <GuardrailChecks checks={checks} onOpen={selectConsult} />
            ) : null}
          </>
        );
      }}
    />
  );
}

/** The checks a tool call went through, each opening its consult. */
export function GuardrailChecks({
  checks,
  onOpen,
}: {
  checks: TraceConsult[];
  onOpen: (key: string) => void;
}) {
  return (
    <OverviewSection title="Guardrail checks">
      <ul className="-mx-1.5 space-y-0.5">
        {checks.map((check) => (
          <li key={check.key}>
            <UnstyledButton
              onClick={() => onOpen(check.key)}
              className="flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs hover:bg-muted"
            >
              <DecisionIcon consult={check} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-mono">
                  {check.externalName}
                </span>
                <span className="block truncate text-[11px] text-muted-foreground">
                  <RoleTerm role={check.role} /> ·{" "}
                  {check.beforeCall ? "before the call" : "on the result"}
                </span>
              </span>
              <span
                className={cn(
                  "shrink-0 rounded-sm px-1 text-[10px] leading-4 font-medium",
                  DECISION_TONE[check.decision].chip,
                )}
              >
                {DECISION_TONE[check.decision].label}
              </span>
            </UnstyledButton>
          </li>
        ))}
      </ul>
    </OverviewSection>
  );
}

export function DecisionIcon({
  consult,
  className,
}: {
  consult: TraceConsult;
  className?: string;
}) {
  const Icon =
    consult.decision === "blocked"
      ? ShieldX
      : consult.outcome !== "answered"
        ? ShieldAlert
        : ShieldCheck;
  return (
    <Icon
      aria-hidden="true"
      className={cn(
        "size-3.5 shrink-0",
        consult.decision === "blocked"
          ? "text-rose-600 dark:text-rose-400"
          : consult.outcome !== "answered"
            ? "text-amber-600 dark:text-amber-400"
            : "text-muted-foreground",
        className,
      )}
    />
  );
}

function DecisionLine({ consult }: { consult: TraceConsult }) {
  return (
    <span
      className={cn(
        "inline-flex h-4 items-center rounded-sm px-1 text-[10px] leading-none font-medium",
        DECISION_TONE[consult.decision].chip,
      )}
    >
      {DECISION_TONE[consult.decision].label}
    </span>
  );
}

/**
 * Why a tool call moved the session's label: the change, the reason in
 * words, and the policy excerpt that made it.
 */
export function LabelChangeWhy({
  before,
  after,
  onOpenConsult,
}: {
  before: LabelSegment;
  after: LabelSegment;
  onOpenConsult: (key: string) => void;
}) {
  const cause = after.cause;
  if (!cause) return null;
  const parts: { name: string; from: string; to: string; tone: string }[] = [];
  if (before.trust !== after.trust) {
    parts.push({
      name: "Trust",
      from: trustTone(before.trust).label,
      to: trustTone(after.trust).label,
      tone: trustTone(after.trust).text,
    });
  }
  if (before.audience !== after.audience) {
    parts.push({
      name: "Audience",
      from: audienceTone(before.audience).label,
      to: audienceTone(after.audience).label,
      tone: audienceTone(after.audience).text,
    });
  }
  return (
    <OverviewSection title="Why the label changed">
      <ul className="space-y-0.5">
        {parts.map((part) => (
          <li key={part.name} className="flex items-center gap-1.5 text-xs">
            <span className="w-14 shrink-0 text-muted-foreground">
              {part.name}
            </span>
            <span className="text-muted-foreground line-through decoration-muted-foreground/40">
              {part.from}
            </span>
            <ArrowRight
              className="size-3 shrink-0 text-muted-foreground/60"
              aria-hidden="true"
            />
            <span className={cn("font-medium", part.tone)}>{part.to}</span>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs leading-[18px] text-foreground/85">
        {cause.explanation}
      </p>
      {cause.rule ? (
        <figure className="mt-2 overflow-hidden rounded-md border bg-background/60">
          <figcaption className="flex items-center justify-between gap-2 border-b px-2 py-1 text-[10px] text-muted-foreground">
            <span className="truncate">{cause.ruleSource}</span>
            {cause.ruleHref ? (
              <Link
                href={cause.ruleHref}
                className="shrink-0 text-primary underline-offset-4 hover:underline"
              >
                Open in policy
              </Link>
            ) : (
              <span className="shrink-0 font-mono">toml</span>
            )}
          </figcaption>
          <CodeBlock
            code={cause.rule}
            language="toml"
            className="rounded-none border-0"
            // The highlighter sets text-sm on its <code>; match the sentence
            // above instead.
            contentClassName="max-h-40 overflow-auto [&_code]:!text-xs [&_code]:!leading-[18px]"
            // Policy lines keep their shape; a long one scrolls sideways.
            contentStyle={{
              fontSize: "0.75rem",
              padding: "0.375rem 0.5rem",
              overflowX: "auto",
              whiteSpace: "pre",
            }}
          />
        </figure>
      ) : null}
      {cause.rule ? (
        <p className="mt-1 text-[11px] text-muted-foreground">
          The rule your policy applies to this tool today.
        </p>
      ) : null}
      {cause.consultKey ? (
        <Button
          variant="link"
          size="xs"
          onClick={() => cause.consultKey && onOpenConsult(cause.consultKey)}
          className="mt-1 h-auto px-0 text-xs"
        >
          Open the check that decided it
        </Button>
      ) : null}
    </OverviewSection>
  );
}

/** A guardrail role in words, explained on hover. */
export function RoleTerm({ role }: { role: TraceConsult["role"] }) {
  return <Term label={ROLE_LABEL[role]} explanation={ROLE_EXPLANATION[role]} />;
}

/** A check's outcome in words, explained on hover. */
export function DecisionTerm({
  decision,
  className,
}: {
  decision: TraceConsult["decision"];
  className?: string;
}) {
  return (
    <Term
      label={DECISION_TONE[decision].label}
      explanation={DECISION_EXPLANATION[decision]}
      className={cn(DECISION_TONE[decision].text, className)}
    />
  );
}

export const ROLE_EXPLANATION: Record<TraceConsult["role"], string> = {
  authority:
    "Decides whether a call may run at all: allows it, blocks it, or asks a person to approve it first.",
  annotator:
    "Reads what a tool returned and labels it: how far it can be trusted, and who may see it.",
  sanitizer:
    "Cleans a tool's result before the agent sees it, such as redacting personal data.",
  audience_source:
    "Looks up who belongs to an audience, such as the members of a team or channel.",
};

const DECISION_EXPLANATION: Record<TraceConsult["decision"], string> = {
  allowed: "The call was allowed to run.",
  approved: "A person approved the call before it ran.",
  blocked: "The call was stopped and never ran.",
  labeled:
    "The result was labeled; the session's trust or audience may have changed.",
  redacted: "Parts of the result were removed before the agent saw them.",
};

function Term({
  label,
  explanation,
  className,
}: {
  label: string;
  explanation: string;
  className?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={cn(
            "cursor-help underline decoration-muted-foreground/50 decoration-dotted underline-offset-[3px]",
            className,
          )}
        >
          {label}
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-60">{explanation}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The consult log links here for one check's result, and the details pane
 * sits below the request list: bring it into view once it has rendered, so
 * no one has to scroll down to find what they clicked.
 */
function revealConsultDetails(framesLeft = 30) {
  const pane = document.querySelector(
    'section[aria-label="Guardrail consult details"]',
  );
  if (pane) {
    pane.scrollIntoView({ block: "start", behavior: "smooth" });
    return;
  }
  if (framesLeft > 0) {
    requestAnimationFrame(() => revealConsultDetails(framesLeft - 1));
  }
}
