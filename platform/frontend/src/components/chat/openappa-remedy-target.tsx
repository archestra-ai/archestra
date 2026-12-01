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
  chainId: string;
  blockedToolCallId: string;
  toolName: string;
  displayTitle: string;
  circleLabel: string;
  input: unknown;
  argSummary: string | null;
  conciseArgSummary: string | null;
  sameToolBlockedCount: number;
  duplicateArgOccurrence: number;
  duplicateArgCount: number;
  remedyToolCallIds: readonly string[];
  releasedToolCallId: string | null;
  memberToolCallIds: readonly string[];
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
  byReleasedToolCallId: ReadonlyMap<string, BlockedAttemptTarget>;
  byMemberToolCallId: ReadonlyMap<string, BlockedAttemptTarget>;
  blockedAttempts: readonly BlockedAttemptTarget[];
};

export type LinearizedToolSegment<T> =
  | {
      kind: "chain";
      chain: BlockedAttemptTarget;
      items: readonly T[];
    }
  | {
      kind: "standalone";
      item: T;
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
  byReleasedToolCallId: new Map(),
  byMemberToolCallId: new Map(),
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
    const resolvedShortName =
      getToolShortName(resolved.toolName) ?? resolved.toolName;
    const isRemedy = resolvedShortName === TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME;

    if (isRemedy) {
      const offer = remedyOffer(resolved.input);
      const target = offer && blockedByOfferId.get(offer.offerId);
      if (target) {
        target.remedyToolCallIds.push(toolCallId);
        const remedyErrored = Boolean(
          call.errorText ??
          getToolErrorText({
            part: call.part,
            toolResultPart: call.toolResultPart ?? null,
          }) ??
          (call.part.state === "output-error" ? "error" : undefined),
        );
        if (!remedyErrored) {
          target.hasNonErrorRemedy = true;
        }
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
      const isRefusal =
        Boolean(errorText) ||
        hasAppaRefusal(output) ||
        structuredOfferIds(output).length > 0;
      if (isRefusal) {
        offerIds = uniqueStrings([
          ...extractOfferIds(output),
          ...extractOfferIds(errorText),
        ]);
        attemptedCall = resolved;
      } else {
        // Not a refusal and not a Guardrails notice/control call: check if it is
        // the released retry of an earlier blocked attempt whose remedy ran.
        const candidateInput = withoutProxyTransportArguments({
          toolName: resolved.toolName,
          shortName: getToolShortName(resolved.toolName),
          input: resolved.input,
        });
        const signature = canonicalCallSignature(
          resolved.toolName,
          candidateInput,
        );
        const matchingAttempt = blockedAttempts.find(
          (pending) =>
            pending.releasedToolCallId === null &&
            pending.hasNonErrorRemedy &&
            pending.canonicalSignature === signature,
        );
        if (matchingAttempt) {
          matchingAttempt.releasedToolCallId = toolCallId;
          continue;
        }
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
      canonicalSignature: canonicalCallSignature(attemptedCall.toolName, input),
      remedyToolCallIds: [],
      hasNonErrorRemedy: false,
      releasedToolCallId: null,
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
  const rawSummaries = new Map<PendingBlockedAttempt, string | null>();
  for (const attempt of blockedAttempts) {
    const label = circleLabel(attempt.toolName);
    sameToolCounts.set(label, (sameToolCounts.get(label) ?? 0) + 1);
    rawSummaries.set(attempt, summarizeInput(attempt.input));
  }

  // Shorten long path summaries to basenames only when basenames remain unique
  // across blocked calls of the same tool.
  const candidateConcise = new Map<PendingBlockedAttempt, string | null>();
  const conciseCountsByTool = new Map<string, number>();
  for (const attempt of blockedAttempts) {
    const label = circleLabel(attempt.toolName);
    const raw = rawSummaries.get(attempt) ?? null;
    const concise = raw ? shortenPathSummary(raw) : null;
    candidateConcise.set(attempt, concise);
    if (concise) {
      const key = `${label}\0${concise}`;
      conciseCountsByTool.set(key, (conciseCountsByTool.get(key) ?? 0) + 1);
    }
  }

  const exactDuplicateCounts = new Map<string, number>();
  const resolvedConcise = new Map<PendingBlockedAttempt, string | null>();
  for (const attempt of blockedAttempts) {
    const label = circleLabel(attempt.toolName);
    const raw = rawSummaries.get(attempt) ?? null;
    const short = candidateConcise.get(attempt) ?? null;
    const rawCountKey = `${label}\0${raw ?? ""}`;
    exactDuplicateCounts.set(
      rawCountKey,
      (exactDuplicateCounts.get(rawCountKey) ?? 0) + 1,
    );
    const shortIsAmbiguous =
      short !== null &&
      short !== raw &&
      (conciseCountsByTool.get(`${label}\0${short}`) ?? 0) > 1;
    resolvedConcise.set(attempt, shortIsAmbiguous ? raw : short);
  }

  const duplicateOccurrences = new Map<string, number>();
  const finalized = new Map<PendingBlockedAttempt, BlockedAttemptTarget>();
  const byBlockedToolCallId = new Map<string, BlockedAttemptTarget>();
  const byReleasedToolCallId = new Map<string, BlockedAttemptTarget>();
  const byMemberToolCallId = new Map<string, BlockedAttemptTarget>();

  for (const attempt of blockedAttempts) {
    const label = circleLabel(attempt.toolName);
    const argSummary = rawSummaries.get(attempt) ?? null;
    const dupKey = `${label}\0${argSummary ?? ""}`;
    const duplicateArgOccurrence = (duplicateOccurrences.get(dupKey) ?? 0) + 1;
    duplicateOccurrences.set(dupKey, duplicateArgOccurrence);
    const memberToolCallIds = uniqueStrings([
      attempt.blockedToolCallId,
      ...attempt.remedyToolCallIds,
      ...(attempt.releasedToolCallId ? [attempt.releasedToolCallId] : []),
    ]);
    const target: BlockedAttemptTarget = {
      chainId: attempt.blockedToolCallId,
      blockedToolCallId: attempt.blockedToolCallId,
      toolName: attempt.toolName,
      displayTitle: getToolCardTitle(attempt.toolName) ?? attempt.toolName,
      circleLabel: label,
      input: attempt.input,
      argSummary,
      conciseArgSummary: resolvedConcise.get(attempt) ?? null,
      sameToolBlockedCount: sameToolCounts.get(label) ?? 1,
      duplicateArgOccurrence,
      duplicateArgCount: exactDuplicateCounts.get(dupKey) ?? 1,
      remedyToolCallIds: attempt.remedyToolCallIds,
      releasedToolCallId: attempt.releasedToolCallId,
      memberToolCallIds,
    };
    finalized.set(attempt, target);
    byBlockedToolCallId.set(target.blockedToolCallId, target);
    if (target.releasedToolCallId) {
      byReleasedToolCallId.set(target.releasedToolCallId, target);
    }
    for (const memberId of memberToolCallIds) {
      byMemberToolCallId.set(memberId, target);
    }
  }

  const byRemedyToolCallId = new Map<string, BlockedAttemptTarget>();
  for (const link of remedyLinks) {
    const target = finalized.get(link.target);
    if (target) byRemedyToolCallId.set(link.remedyToolCallId, target);
  }

  return {
    byRemedyToolCallId,
    byBlockedToolCallId,
    byReleasedToolCallId,
    byMemberToolCallId,
    blockedAttempts: blockedAttempts.map(
      (attempt) => finalized.get(attempt) as BlockedAttemptTarget,
    ),
  };
}

/**
 * Linearises a slice of tool calls (a single CompactToolGroup row or a
 * SubagentToolCalls list) so each guarded call's blocked attempt, remedy
 * execution(s), and released retry sit together in causal order at the anchor
 * position of that chain's first call in the slice, while unrelated parallel
 * calls keep their natural positions around them.
 */
export function linearizeByGuardedChain<T>(
  items: readonly T[],
  getToolCallId: (item: T) => string | undefined,
  targets: RemedyTargetCollection,
): LinearizedToolSegment<T>[] {
  if (items.length <= 1 || targets.blockedAttempts.length === 0) {
    return items.map((item) => {
      const id = getToolCallId(item);
      const chain = id ? targets.byMemberToolCallId.get(id) : undefined;
      return chain
        ? { kind: "chain", chain, items: [item] }
        : { kind: "standalone", item };
    });
  }

  const itemsByChainId = new Map<string, T[]>();
  for (const item of items) {
    const id = getToolCallId(item);
    const chain = id ? targets.byMemberToolCallId.get(id) : undefined;
    if (!chain) continue;
    const bucket = itemsByChainId.get(chain.chainId);
    if (bucket) {
      bucket.push(item);
    } else {
      itemsByChainId.set(chain.chainId, [item]);
    }
  }

  if (itemsByChainId.size === 0) {
    return items.map((item) => ({ kind: "standalone", item }));
  }

  // Sort each chain's bucket into canonical causal order:
  // blocked attempt -> remedy call(s) -> released retry.
  for (const [chainId, bucket] of itemsByChainId) {
    if (bucket.length <= 1) continue;
    const chain = targets.byBlockedToolCallId.get(chainId);
    if (!chain) continue;
    const rankById = new Map(
      chain.memberToolCallIds.map((memberId, idx) => [memberId, idx]),
    );
    bucket.sort((left, right) => {
      const leftRank =
        rankById.get(getToolCallId(left) ?? "") ?? Number.MAX_SAFE_INTEGER;
      const rightRank =
        rankById.get(getToolCallId(right) ?? "") ?? Number.MAX_SAFE_INTEGER;
      return leftRank - rightRank;
    });
  }

  const emittedChains = new Set<string>();
  const segments: LinearizedToolSegment<T>[] = [];
  for (const item of items) {
    const id = getToolCallId(item);
    const chain = id ? targets.byMemberToolCallId.get(id) : undefined;
    if (!chain) {
      segments.push({ kind: "standalone", item });
      continue;
    }
    if (emittedChains.has(chain.chainId)) continue;
    emittedChains.add(chain.chainId);
    segments.push({
      kind: "chain",
      chain,
      items: itemsByChainId.get(chain.chainId) ?? [item],
    });
  }

  return segments;
}

export function getRemedyCircleAccessibleLabel(
  target: BlockedAttemptTarget,
): string {
  if (target.sameToolBlockedCount === 1) {
    return `execute remedy plan for ${target.circleLabel}`;
  }
  return `execute remedy plan for ${target.circleLabel}${accessibleTargetQualifier(target)}`;
}

export function getBlockedCircleAccessibleLabel(
  target: BlockedAttemptTarget,
): string | null {
  if (target.sameToolBlockedCount === 1) return null;
  return `${target.circleLabel}${accessibleTargetQualifier(target)}`;
}

export function getReleasedCircleAccessibleLabel(
  target: BlockedAttemptTarget,
): string | null {
  if (target.sameToolBlockedCount === 1) return null;
  return `${target.circleLabel}${accessibleTargetQualifier(target)}`;
}

export function getGuardedChainGroupLabel(
  target: BlockedAttemptTarget,
): string {
  const detail = target.conciseArgSummary
    ? ` (${ariaSummary(target.conciseArgSummary)})`
    : "";
  return `Guarded call: ${target.circleLabel}${detail}`;
}

export function RemedyTargetSubtitle({
  target,
}: {
  target: BlockedAttemptTarget;
}) {
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded bg-orange-500/10 px-1.5 py-0.5 text-[11px] text-orange-700 dark:bg-orange-400/15 dark:text-orange-300">
      <span className="shrink-0">For</span>
      <span className="min-w-0 truncate font-mono font-medium">
        {target.displayTitle}
      </span>
      {target.conciseArgSummary ? (
        <span className="min-w-0 truncate font-mono opacity-80">
          {`· ${target.conciseArgSummary}`}
        </span>
      ) : null}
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
  canonicalSignature: string;
  remedyToolCallIds: string[];
  hasNonErrorRemedy: boolean;
  releasedToolCallId: string | null;
};

function accessibleTargetQualifier(target: BlockedAttemptTarget): string {
  const summary = target.conciseArgSummary
    ? ariaSummary(target.conciseArgSummary)
    : null;
  const repeatWord =
    target.duplicateArgCount > 1
      ? (ORDINAL_WORDS[target.duplicateArgOccurrence - 1] ??
        `repeat ${target.duplicateArgOccurrence}`)
      : null;
  if (summary && repeatWord) return ` (${summary}, ${repeatWord} call)`;
  if (summary) return ` (${summary})`;
  if (repeatWord) return ` (${repeatWord} call)`;
  return "";
}

function canonicalCallSignature(toolName: string, input: unknown): string {
  const normalizedInput =
    input === undefined || (isRecord(input) && Object.keys(input).length === 0)
      ? {}
      : input;
  return `${toolName}\0${stableStringify(normalizedInput)}`;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries
    .map(
      ([key, entryValue]) =>
        `${JSON.stringify(key)}:${stableStringify(entryValue)}`,
    )
    .join(",")}}`;
}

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

function shortenPathSummary(summary: string): string {
  if (summary.length <= 28 || !summary.includes("/") || summary.includes(" ")) {
    return summary;
  }
  const parts = summary.split("/").filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 1] : summary;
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

const ORDINAL_WORDS = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
] as const;

const ARGUMENT_SUMMARY_KEYS = [
  "path",
  "file_path",
  "filepath",
  "file",
  "filename",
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
