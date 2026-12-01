"use client";

import type { UIMessage } from "@ai-sdk/react";
import {
  ARCHESTRA_MCP_CATALOG_ID,
  type ArchestraToolShortName,
  parseFullToolName,
  TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
  TOOL_GET_REMEDY_PLANS_SHORT_NAME,
  TOOL_RUN_TOOL_SHORT_NAME,
} from "@archestra/shared";
import type { DynamicToolUIPart, ToolUIPart } from "ai";
import { BotIcon } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";
import { SectionLabel, ToolInputBody } from "@/components/ai-elements/tool";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import { Button } from "@/components/ui/button";
import {
  getToolErrorText,
  hasToolRequest,
} from "@/lib/chat/chat-tools-display.utils";
import { useArchestraMcpIdentity } from "@/lib/mcp/archestra-mcp-server";
import {
  getToolCardTitle,
  resolveRunToolTargetName,
} from "./chat-messages.utils";
import { getBlockedAttempt } from "./openappa-blocked-attempt";
import { runToolArguments } from "./openappa-policy-change.utils";
import { withoutProxyTransportArguments } from "./proxy-transport-arguments";
import type { ToolIconMap } from "./tool-icon-map";

export type BlockedAttemptTarget = {
  blockedToolCallId: string;
  toolName: string;
  displayTitle: string;
  circleLabel: string;
  input: unknown;
  argSummary: string | null;
  attemptNumber: number;
  totalBlockedAttempts: number;
  sameToolAttemptNumber: number;
  sameToolBlockedCount: number;
  remedyToolCallIds: readonly string[];
};

export type RemedyToolCall = {
  toolName: string;
  part: ToolUIPart | DynamicToolUIPart;
  toolResultPart?: ToolUIPart | DynamicToolUIPart | null;
  errorText?: string;
};

export type RemedyTargetCollection = {
  byRemedyToolCallId: ReadonlyMap<string, BlockedAttemptTarget>;
  byBlockedToolCallId: ReadonlyMap<string, BlockedAttemptTarget>;
  blockedAttempts: readonly BlockedAttemptTarget[];
};

type RemedyOpenRequest = {
  toolCallId: string;
  sourceToolCallId?: string;
  nonce: number;
};

type RemedyTargetsContextValue = {
  targets: RemedyTargetCollection;
  activeToolCallIds: ReadonlySet<string>;
  setToolCallActive: (toolCallId: string, active: boolean) => void;
  openRequest: RemedyOpenRequest | null;
  openToolCall: (toolCallId: string, sourceToolCallId?: string) => void;
};

const EMPTY_COLLECTION: RemedyTargetCollection = {
  byRemedyToolCallId: new Map(),
  byBlockedToolCallId: new Map(),
  blockedAttempts: [],
};
const RemedyTargetsContext = createContext<RemedyTargetsContextValue | null>(
  null,
);

export function RemedyTargetsProvider({
  value,
  children,
}: {
  value: RemedyTargetCollection;
  children: ReactNode;
}) {
  const [activeToolCallIds, setActiveToolCallIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [openRequest, setOpenRequest] = useState<RemedyOpenRequest | null>(
    null,
  );
  const setToolCallActive = useCallback(
    (toolCallId: string, active: boolean) => {
      setActiveToolCallIds((current) => {
        if (current.has(toolCallId) === active) return current;
        const next = new Set(current);
        if (active) {
          next.add(toolCallId);
        } else {
          next.delete(toolCallId);
        }
        return next;
      });
    },
    [],
  );
  const openToolCall = useCallback(
    (toolCallId: string, sourceToolCallId?: string) => {
      setOpenRequest((current) => ({
        toolCallId,
        sourceToolCallId,
        nonce: (current?.nonce ?? 0) + 1,
      }));
    },
    [],
  );
  const contextValue = useMemo<RemedyTargetsContextValue>(
    () => ({
      targets: value,
      activeToolCallIds,
      setToolCallActive,
      openRequest,
      openToolCall,
    }),
    [value, activeToolCallIds, setToolCallActive, openRequest, openToolCall],
  );

  return (
    <RemedyTargetsContext.Provider value={contextValue}>
      {children}
    </RemedyTargetsContext.Provider>
  );
}

export function useRemedyTargetsContext() {
  return useContext(RemedyTargetsContext);
}

export function useRemedyTarget(
  toolCallId: string | undefined,
): BlockedAttemptTarget | null {
  const context = useRemedyTargetsContext();
  return (
    (toolCallId && context?.targets.byRemedyToolCallId.get(toolCallId)) || null
  );
}

export function collectRemedyTargets(
  messages: UIMessage[],
  getToolShortName: (name: string) => ArchestraToolShortName | null,
): RemedyTargetCollection {
  const calls: RemedyToolCall[] = [];
  const byToolCallId = new Map<string, RemedyToolCall>();

  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts ?? []) {
      if (hasParentToolCallId(part)) continue;
      const toolName = toolNameFromPart(part);
      if (
        !toolName ||
        !("toolCallId" in part) ||
        typeof part.toolCallId !== "string"
      ) {
        continue;
      }
      const toolPart = part as ToolUIPart | DynamicToolUIPart;
      const existing = byToolCallId.get(part.toolCallId);
      if (existing) {
        if (
          toolPart.state === "output-available" &&
          existing.part.state !== "output-available"
        ) {
          existing.toolResultPart = toolPart;
          existing.errorText = getToolErrorText({
            part: existing.part,
            toolResultPart: toolPart,
          });
        }
        continue;
      }
      const call: RemedyToolCall = {
        toolName,
        part: toolPart,
        toolResultPart: null,
      };
      call.errorText = getToolErrorText({
        part: toolPart,
        toolResultPart: null,
      });
      byToolCallId.set(part.toolCallId, call);
      calls.push(call);
    }
  }

  return collectRemedyTargetsFromCalls(calls, getToolShortName);
}

export function collectRemedyTargetsFromCalls(
  calls: readonly RemedyToolCall[],
  getToolShortName: (name: string) => ArchestraToolShortName | null,
): RemedyTargetCollection {
  const blockedByOfferId = new Map<string, PendingBlockedAttempt>();
  const blockedAttempts: PendingBlockedAttempt[] = [];
  const remedyLinks: {
    remedyToolCallId: string;
    target: PendingBlockedAttempt;
  }[] = [];

  for (const call of calls) {
    const toolCallId = call.part.toolCallId;
    if (typeof toolCallId !== "string" || toolCallId.length === 0) continue;
    const blockedAttempt = getBlockedAttempt({
      part: call.part,
      toolName: call.toolName,
      getToolShortName,
    });
    const resolved = resolveCall(call, getToolShortName);
    const isRemedy =
      (getToolShortName(resolved.toolName) ?? resolved.toolName) ===
      TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME;

    if (isRemedy) {
      const offer = remedyOffer(resolved.input);
      const target = offer && blockedByOfferId.get(offer.offerId);
      if (target) {
        target.remedyToolCallIds.push(toolCallId);
        remedyLinks.push({ remedyToolCallId: toolCallId, target });
      }
      continue;
    }

    let offerIds: readonly string[] = [];
    let attemptedCall: { toolName: string; input: unknown } | null = null;
    if (blockedAttempt) {
      const ruling = isRecord(call.part.input)
        ? call.part.input.ruling
        : undefined;
      offerIds = uniqueStrings([
        ...extractOfferIds(ruling),
        ...extractOfferIds(call.toolResultPart?.output ?? call.part.output),
      ]);
      attemptedCall = blockedAttempt;
    } else if (
      getToolShortName(call.toolName) !== TOOL_GET_REMEDY_PLANS_SHORT_NAME
    ) {
      const output = call.toolResultPart?.output ?? call.part.output;
      const errorText =
        call.errorText ??
        getToolErrorText({
          part: call.part,
          toolResultPart: call.toolResultPart ?? null,
        });
      if (
        errorText ||
        hasAppaRefusal(output) ||
        structuredOfferIds(output).length > 0
      ) {
        offerIds = uniqueStrings([
          ...extractOfferIds(output),
          ...extractOfferIds(errorText),
        ]);
        attemptedCall = resolved;
      }
    }

    if (!attemptedCall || offerIds.length === 0) continue;
    const input = withoutProxyTransportArguments({
      toolName: attemptedCall.toolName,
      shortName: getToolShortName(attemptedCall.toolName),
      input: attemptedCall.input,
    });
    const pending: PendingBlockedAttempt = {
      blockedToolCallId: toolCallId,
      toolName: attemptedCall.toolName,
      input,
      remedyToolCallIds: [],
    };
    blockedAttempts.push(pending);
    for (const offerId of offerIds) {
      if (!blockedByOfferId.has(offerId)) {
        blockedByOfferId.set(offerId, pending);
      }
    }
  }

  if (blockedAttempts.length === 0) return EMPTY_COLLECTION;

  const sameToolCounts = new Map<string, number>();
  for (const attempt of blockedAttempts) {
    const label = circleLabel(attempt.toolName);
    sameToolCounts.set(label, (sameToolCounts.get(label) ?? 0) + 1);
  }
  const sameToolOrdinals = new Map<string, number>();
  const finalized = new Map<PendingBlockedAttempt, BlockedAttemptTarget>();
  const byBlockedToolCallId = new Map<string, BlockedAttemptTarget>();

  blockedAttempts.forEach((attempt, index) => {
    const label = circleLabel(attempt.toolName);
    const sameToolAttemptNumber = (sameToolOrdinals.get(label) ?? 0) + 1;
    sameToolOrdinals.set(label, sameToolAttemptNumber);
    const target: BlockedAttemptTarget = {
      blockedToolCallId: attempt.blockedToolCallId,
      toolName: attempt.toolName,
      displayTitle: getToolCardTitle(attempt.toolName) ?? attempt.toolName,
      circleLabel: label,
      input: attempt.input,
      argSummary: summarizeInput(attempt.input),
      attemptNumber: index + 1,
      totalBlockedAttempts: blockedAttempts.length,
      sameToolAttemptNumber,
      sameToolBlockedCount: sameToolCounts.get(label) ?? 1,
      remedyToolCallIds: attempt.remedyToolCallIds,
    };
    finalized.set(attempt, target);
    byBlockedToolCallId.set(target.blockedToolCallId, target);
  });

  const byRemedyToolCallId = new Map<string, BlockedAttemptTarget>();
  for (const link of remedyLinks) {
    const target = finalized.get(link.target);
    if (target) byRemedyToolCallId.set(link.remedyToolCallId, target);
  }

  return {
    byRemedyToolCallId,
    byBlockedToolCallId,
    blockedAttempts: blockedAttempts.map(
      (attempt) => finalized.get(attempt) as BlockedAttemptTarget,
    ),
  };
}

export function getRemedyCircleAccessibleLabel(
  target: BlockedAttemptTarget,
  allTargets: readonly BlockedAttemptTarget[],
): string {
  if (target.sameToolBlockedCount === 1) {
    return `execute remedy plan for ${target.circleLabel}`;
  }
  const attempt = needsAttemptNumber(target, allTargets)
    ? ` #${target.attemptNumber}`
    : "";
  const summary = target.argSummary
    ? ` (${ariaSummary(target.argSummary)})`
    : "";
  return `execute remedy plan for ${target.circleLabel}${attempt}${summary}`;
}

export function getBlockedCircleAccessibleLabel(
  target: BlockedAttemptTarget,
  allTargets: readonly BlockedAttemptTarget[],
): string | null {
  if (target.sameToolBlockedCount === 1) return null;
  const attempt = needsAttemptNumber(target, allTargets)
    ? ` #${target.attemptNumber}`
    : "";
  const summary = target.argSummary
    ? ` (${ariaSummary(target.argSummary)})`
    : "";
  return `${target.circleLabel}${attempt}${summary}`;
}

export function RemedyTargetSubtitle({
  target,
}: {
  target: BlockedAttemptTarget;
}) {
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded bg-orange-500/10 px-1.5 py-0.5 text-[11px] text-orange-700 dark:bg-orange-400/15 dark:text-orange-300">
      <span className="shrink-0">
        {target.totalBlockedAttempts >= 2
          ? `For blocked #${target.attemptNumber}`
          : "For blocked"}
      </span>
      <span className="min-w-0 truncate font-mono font-medium">
        {target.displayTitle}
      </span>
    </span>
  );
}

export function RemedyBlockedCallSection({
  target,
  toolIconMap,
  onShowBlockedCall,
}: {
  target: BlockedAttemptTarget;
  toolIconMap?: ToolIconMap;
  onShowBlockedCall?: () => void;
}) {
  const { isToolName } = useArchestraMcpIdentity();
  const iconInfo = toolIconMap?.get(target.toolName);
  const icon = iconInfo?.icon;
  const catalogId =
    iconInfo?.catalogId ??
    (isToolName(target.toolName) ? ARCHESTRA_MCP_CATALOG_ID : undefined);

  return (
    <div
      className="space-y-2 border-b border-border/60 bg-muted/20 p-3"
      data-testid="remedy-blocked-call"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionLabel accent="bg-orange-400">Blocked call</SectionLabel>
        {onShowBlockedCall ? (
          <Button
            type="button"
            variant="link"
            size="xs"
            className="h-auto px-0"
            onClick={onShowBlockedCall}
          >
            <span>Show blocked call</span>
          </Button>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {icon || catalogId ? (
          <McpCatalogIcon icon={icon} catalogId={catalogId} size={14} />
        ) : (
          <BotIcon className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 font-mono text-xs font-medium text-foreground [overflow-wrap:anywhere]">
          {target.displayTitle}
        </span>
        {target.totalBlockedAttempts >= 2 ? (
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            {`Blocked attempt ${target.attemptNumber} of ${target.totalBlockedAttempts}`}
          </span>
        ) : null}
      </div>
      {hasToolRequest(target.input) ? (
        <ToolInputBody input={target.input} />
      ) : null}
    </div>
  );
}

export function scrollRemedyToolCallIntoView(toolCallId: string) {
  const scroll = () => {
    const element = [
      ...document.querySelectorAll<HTMLElement>("[data-remedy-tool-call-id]"),
    ].find((candidate) => candidate.dataset.remedyToolCallId === toolCallId);
    if (!element || typeof element.scrollIntoView !== "function") return;
    const prefersReducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.scrollIntoView({
      behavior: prefersReducedMotion ? "auto" : "smooth",
      block: "nearest",
    });
  };
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(scroll);
  } else {
    scroll();
  }
}

type PendingBlockedAttempt = {
  blockedToolCallId: string;
  toolName: string;
  input: unknown;
  remedyToolCallIds: string[];
};

function resolveCall(
  call: RemedyToolCall,
  getToolShortName: (name: string) => ArchestraToolShortName | null,
): { toolName: string; input: unknown } {
  const toolName = resolveRunToolTargetName(call.part, call.toolName, {
    getToolShortName,
  });
  if (getToolShortName(call.toolName) !== TOOL_RUN_TOOL_SHORT_NAME) {
    return { toolName, input: call.part.input };
  }
  const wrapped = call.part.input as { tool_args?: unknown } | undefined;
  return { toolName, input: runToolArguments(wrapped?.tool_args) };
}

function remedyOffer(
  input: unknown,
): { offerId: string; plan: string | null } | null {
  if (!isRecord(input)) return null;
  const offerId = nonEmptyString(input.offer_id);
  if (!offerId) return null;
  return { offerId, plan: nonEmptyString(input.plan) };
}

function summarizeInput(input: unknown): string | null {
  if (!hasToolRequest(input)) return null;
  if (!isRecord(input)) return primitiveText(input);
  for (const key of ARGUMENT_SUMMARY_KEYS) {
    const text = primitiveText(input[key]);
    if (text) return text;
  }
  for (const [key, value] of Object.entries(input)) {
    const text = primitiveText(value);
    if (text) return `${key}: ${text}`;
  }
  const keys = Object.keys(input);
  return keys.length > 0 ? `keys: ${keys.slice(0, 4).join(", ")}` : null;
}

function primitiveText(value: unknown): string | null {
  if (
    typeof value !== "string" &&
    typeof value !== "number" &&
    typeof value !== "boolean"
  ) {
    return null;
  }
  const text = String(value).replace(/\s+/g, " ").trim();
  return text.length > 0 ? text : null;
}

function ariaSummary(summary: string): string {
  return summary.length > 48 ? `${summary.slice(0, 47).trimEnd()}…` : summary;
}

function needsAttemptNumber(
  target: BlockedAttemptTarget,
  allTargets: readonly BlockedAttemptTarget[],
): boolean {
  if (!target.argSummary) return true;
  return allTargets.some(
    (candidate) =>
      candidate.blockedToolCallId !== target.blockedToolCallId &&
      candidate.circleLabel === target.circleLabel &&
      candidate.argSummary === target.argSummary,
  );
}

function circleLabel(toolName: string): string {
  return (
    getToolCardTitle(toolName) ??
    parseFullToolName(toolName).toolName.replace(/_/g, " ")
  );
}

function extractOfferIds(value: unknown): string[] {
  if (typeof value === "string") {
    return [...value.matchAll(OFFER_ID_PATTERN)].map((match) => match[1]);
  }
  if (Array.isArray(value))
    return uniqueStrings(value.flatMap(extractOfferIds));
  if (!isRecord(value)) return [];
  const own = nonEmptyString(value.offer_id);
  return uniqueStrings([
    ...(own ? [own] : []),
    ...Object.values(value).flatMap(extractOfferIds),
  ]);
}

function structuredOfferIds(value: unknown): string[] {
  let candidate = value;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return [];
    }
  }
  if (Array.isArray(candidate)) {
    return uniqueStrings(candidate.flatMap(structuredOfferIds));
  }
  if (!isRecord(candidate)) return [];
  const offers = candidate.offers;
  const own = Array.isArray(offers)
    ? offers.flatMap((offer) => {
        if (!isRecord(offer)) return [];
        const id = nonEmptyString(offer.offer_id);
        return id ? [id] : [];
      })
    : [];
  return uniqueStrings([
    ...own,
    ...Object.values(candidate).flatMap((nested) =>
      nested === offers ? [] : structuredOfferIds(nested),
    ),
  ]);
}

function hasAppaRefusal(value: unknown): boolean {
  if (typeof value === "string") {
    const text = value.toLowerCase();
    return (
      text.includes("[appa]") &&
      (text.includes("refus") ||
        text.includes("blocked") ||
        text.includes("denied") ||
        text.includes("cannot run") ||
        text.includes("not authorized"))
    );
  }
  if (Array.isArray(value)) return value.some(hasAppaRefusal);
  if (!isRecord(value)) return false;
  return Object.values(value).some(hasAppaRefusal);
}

function toolNameFromPart(part: UIMessage["parts"][number]): string | null {
  const candidate = part as { type?: string; toolName?: unknown };
  if (candidate.type === "dynamic-tool") {
    return typeof candidate.toolName === "string" ? candidate.toolName : null;
  }
  return typeof candidate.type === "string" &&
    candidate.type.startsWith("tool-")
    ? candidate.type.slice(5)
    : null;
}

function hasParentToolCallId(part: UIMessage["parts"][number]): boolean {
  const candidate = part as {
    parentToolCallId?: unknown;
    data?: { parentToolCallId?: unknown };
  };
  return (
    typeof candidate.parentToolCallId === "string" ||
    typeof candidate.data?.parentToolCallId === "string"
  );
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ARGUMENT_SUMMARY_KEYS = [
  "path",
  "file_path",
  "filepath",
  "file",
  "url",
  "uri",
  "command",
  "cmd",
  "query",
  "q",
  "tool_name",
  "name",
  "id",
  "message_id",
  "channel",
  "repo",
  "repository",
  "owner",
  "subject",
  "title",
] as const;
const OFFER_ID_PATTERN = /offer_id\\?"?\s*:\s*\\*"?\s*([A-Za-z0-9_-]+)/g;
