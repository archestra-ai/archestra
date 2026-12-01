"use client";

import type { UIMessage } from "@ai-sdk/react";
import {
  type ArchestraToolShortName,
  TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
  TOOL_GET_REMEDY_PLANS_SHORT_NAME,
  TOOL_RUN_TOOL_SHORT_NAME,
} from "@archestra/shared";
import type { DynamicToolUIPart, ToolUIPart } from "ai";
import { createContext, type ReactNode, useContext } from "react";
import {
  getToolErrorText,
  hasToolRequest,
} from "@/lib/chat/chat-tools-display.utils";
import {
  getToolCardTitle,
  resolveRunToolTargetName,
} from "./chat-messages.utils";
import { getBlockedAttempt } from "./openappa-blocked-attempt";
import { runToolArguments } from "./openappa-policy-change.utils";
import { withoutProxyTransportArguments } from "./proxy-transport-arguments";

export type BlockedAttemptTarget = {
  blockedToolCallId: string;
  toolName: string;
  displayTitle: string;
  input: unknown;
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
  byMemberToolCallId: ReadonlyMap<string, BlockedAttemptTarget>;
  blockedAttempts: readonly BlockedAttemptTarget[];
};

const EMPTY_COLLECTION: RemedyTargetCollection = {
  byRemedyToolCallId: new Map(),
  byMemberToolCallId: new Map(),
  blockedAttempts: [],
};

const RemedyTargetsContext = createContext<RemedyTargetCollection | null>(null);

export function RemedyTargetsProvider({
  value,
  children,
}: {
  value: RemedyTargetCollection;
  children: ReactNode;
}) {
  return (
    <RemedyTargetsContext.Provider value={value}>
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
  const targets = useRemedyTargetsContext();
  return (toolCallId && targets?.byRemedyToolCallId.get(toolCallId)) || null;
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
      const offerId = remedyOfferId(resolved.input);
      const target = offerId ? blockedByOfferId.get(offerId) : undefined;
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
            pending.remedyToolCallIds.length > 0 &&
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

  const finalized = new Map<PendingBlockedAttempt, BlockedAttemptTarget>();
  const byMemberToolCallId = new Map<string, BlockedAttemptTarget>();

  for (const attempt of blockedAttempts) {
    const memberToolCallIds = uniqueStrings([
      attempt.blockedToolCallId,
      ...attempt.remedyToolCallIds,
      ...(attempt.releasedToolCallId ? [attempt.releasedToolCallId] : []),
    ]);
    const target: BlockedAttemptTarget = {
      blockedToolCallId: attempt.blockedToolCallId,
      toolName: attempt.toolName,
      displayTitle: getToolCardTitle(attempt.toolName) ?? attempt.toolName,
      input: attempt.input,
      remedyToolCallIds: attempt.remedyToolCallIds,
      releasedToolCallId: attempt.releasedToolCallId,
      memberToolCallIds,
    };
    finalized.set(attempt, target);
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
    byMemberToolCallId,
    blockedAttempts: blockedAttempts.map(
      (attempt) => finalized.get(attempt) as BlockedAttemptTarget,
    ),
  };
}

/**
 * Orders each guarded call's blocked attempt, remedy call(s), and released
 * retry together at the position of that chain's first call in the slice,
 * leaving unrelated parallel calls in place.
 */
export function linearizeGuardedCalls<T>(
  items: readonly T[],
  getToolCallId: (item: T) => string | undefined,
  targets: RemedyTargetCollection,
): T[] {
  if (items.length <= 1 || targets.blockedAttempts.length === 0) {
    return [...items];
  }

  const itemsByChainId = new Map<string, T[]>();
  const chainsById = new Map<string, BlockedAttemptTarget>();
  for (const item of items) {
    const id = getToolCallId(item);
    const chain = id ? targets.byMemberToolCallId.get(id) : undefined;
    if (!chain) continue;
    chainsById.set(chain.blockedToolCallId, chain);
    const bucket = itemsByChainId.get(chain.blockedToolCallId);
    if (bucket) {
      bucket.push(item);
    } else {
      itemsByChainId.set(chain.blockedToolCallId, [item]);
    }
  }

  if (itemsByChainId.size === 0) {
    return [...items];
  }

  for (const [chainId, bucket] of itemsByChainId) {
    if (bucket.length <= 1) continue;
    const chain = chainsById.get(chainId);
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
  const ordered: T[] = [];
  for (const item of items) {
    const id = getToolCallId(item);
    const chain = id ? targets.byMemberToolCallId.get(id) : undefined;
    if (!chain) {
      ordered.push(item);
      continue;
    }
    if (emittedChains.has(chain.blockedToolCallId)) continue;
    emittedChains.add(chain.blockedToolCallId);
    const bucket = itemsByChainId.get(chain.blockedToolCallId);
    if (bucket) {
      ordered.push(...bucket);
    } else {
      ordered.push(item);
    }
  }

  return ordered;
}

const PRIMARY_ARG_KEYS = [
  "path",
  "file_path",
  "filepath",
  "filename",
  "file",
  "url",
  "uri",
  "target",
  "name",
  "id",
  "owner",
  "repo",
  "pull_number",
  "issue_number",
  "channel",
  "board",
  "query",
  "command",
  "cmd",
  "message_id",
  "skill",
] as const;

const PRIMARY_KEY_RANK = new Map<string, number>(
  PRIMARY_ARG_KEYS.map((key, index) => [key, index]),
);

/**
 * Formats a blocked call's request parameters into a compact single-line
 * summary for the remedy card header, omitting empty strict-schema placeholder
 * strings when other meaningful fields are present.
 */
export function formatBlockedCallHeaderArgs(
  input: unknown,
): { summary: string; fullTitle: string } | null {
  if (!hasToolRequest(input)) return null;

  const fullTitle = JSON.stringify(input);
  if (!isRecord(input)) {
    return {
      summary: truncateInline(fullTitle, 140),
      fullTitle,
    };
  }

  const defined = Object.entries(input).filter(
    ([, value]) => value !== undefined,
  );
  if (defined.length === 0) return null;

  const nonEmpty = defined.filter(
    ([, value]) => value !== "" && value !== null,
  );
  const active = nonEmpty.length > 0 ? nonEmpty : defined;

  const ordered = active
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => {
      const leftRank =
        PRIMARY_KEY_RANK.get(left.entry[0]) ?? Number.MAX_SAFE_INTEGER;
      const rightRank =
        PRIMARY_KEY_RANK.get(right.entry[0]) ?? Number.MAX_SAFE_INTEGER;
      return leftRank !== rightRank
        ? leftRank - rightRank
        : left.index - right.index;
    })
    .map(({ entry }) => entry);

  const MAX_FIELDS = 4;
  const parts = ordered
    .slice(0, MAX_FIELDS)
    .map(([key, value]) => `${key}: ${formatInlineArgValue(value)}`);
  if (ordered.length > MAX_FIELDS) {
    parts.push(`+${ordered.length - MAX_FIELDS} more`);
  }

  return {
    summary: parts.join(", "),
    fullTitle,
  };
}

export function getRemedyHeaderSlots(
  remedyToolTitle: string,
  target: BlockedAttemptTarget | null | undefined,
): { titleContent?: ReactNode; subtitle?: ReactNode } {
  if (!target) return {};

  const formattedArgs = formatBlockedCallHeaderArgs(target.input);
  const fullLabel = `${remedyToolTitle} for blocked ${target.displayTitle}`;

  return {
    titleContent: (
      <span
        className="min-w-0 text-left text-xs [overflow-wrap:anywhere]"
        data-testid="remedy-blocked-call"
        title={fullLabel}
      >
        <span className="font-mono font-medium text-foreground">
          {remedyToolTitle}
        </span>{" "}
        <span className="font-sans font-normal text-muted-foreground">
          for blocked
        </span>{" "}
        <span className="font-mono font-medium text-foreground">
          {target.displayTitle}
        </span>
      </span>
    ),
    subtitle: formattedArgs ? (
      <span
        className="block font-mono text-[11px] leading-snug text-muted-foreground [overflow-wrap:anywhere]"
        data-testid="remedy-blocked-call-args"
        title={formattedArgs.fullTitle}
      >
        {formattedArgs.summary}
      </span>
    ) : undefined,
  };
}

function formatInlineArgValue(value: unknown): string {
  if (typeof value === "string") {
    const collapsed = value.replace(/\s*\r?\n\s*/g, " ⏎ ");
    return JSON.stringify(truncateInline(collapsed, 96));
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null
  ) {
    return String(value);
  }
  return truncateInline(JSON.stringify(value), 96);
}

function truncateInline(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

type PendingBlockedAttempt = {
  blockedToolCallId: string;
  toolName: string;
  input: unknown;
  canonicalSignature: string;
  remedyToolCallIds: string[];
  releasedToolCallId: string | null;
};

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

function remedyOfferId(input: unknown): string | null {
  if (!isRecord(input)) return null;
  return nonEmptyString(input.offer_id);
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

const OFFER_ID_PATTERN = /offer_id\\?"?\s*:\s*\\*"?\s*([A-Za-z0-9_-]+)/g;
