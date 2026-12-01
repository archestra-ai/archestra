"use client";

import type { UIMessage } from "@ai-sdk/react";
import {
  ARCHESTRA_TOOL_PREFIX,
  ARCHESTRA_TOOL_SHORT_NAMES,
  type ArchestraToolShortName,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
  TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
  TOOL_GET_REMEDY_PLANS_SHORT_NAME,
  TOOL_RUN_TOOL_SHORT_NAME,
} from "@archestra/shared";
import type { DynamicToolUIPart, ToolUIPart } from "ai";
import { createContext, type ReactNode, useContext } from "react";
import { getToolErrorText } from "@/lib/chat/chat-tools-display.utils";
import { resolveRunToolTargetName } from "./chat-messages.utils";
import { runToolArguments } from "./openappa-policy-change.utils";
import { withoutProxyTransportArguments } from "./proxy-transport-arguments";

export type BlockedAttemptTarget = {
  blockedToolCallId: string;
  toolName: string;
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

const BUILTIN_SHORT_NAMES: ReadonlySet<string> = new Set<string>(
  ARCHESTRA_TOOL_SHORT_NAMES,
);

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
        existing.toolResultPart = toolPart;
        existing.errorText = getToolErrorText({
          part: existing.part,
          toolResultPart: toolPart,
        });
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
    const resolvedShortName = resolveBuiltInShortName(
      resolved.toolName,
      getToolShortName,
    );
    const isRemedy = resolvedShortName === TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME;

    if (isRemedy) {
      const offerId = remedyOfferId(resolved.input);
      const target = offerId ? blockedByOfferId.get(offerId) : undefined;
      if (target) {
        target.remedyToolCallIds.push(toolCallId);
        target.stepToolCallIds.push(toolCallId);
        if (offerId && target.currentStageOfferIds.has(offerId)) {
          target.hasRemedyForLatestBlock = true;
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
      resolveBuiltInShortName(call.toolName, getToolShortName) !==
      TOOL_GET_REMEDY_PLANS_SHORT_NAME
    ) {
      const output = call.toolResultPart?.output ?? call.part.output;
      const errorText =
        call.errorText ??
        getToolErrorText({
          part: call.part,
          toolResultPart: call.toolResultPart ?? null,
        });
      const resultState = (call.toolResultPart ?? call.part).state;
      const refusalOfferIds = collectPostCallRefusalOfferIds({
        output,
        errorText,
        resultState,
      });
      if (refusalOfferIds.length > 0) {
        offerIds = refusalOfferIds;
        attemptedCall = resolved;
      } else {
        const candidateInput = withoutProxyTransportArguments({
          toolName: resolved.toolName,
          shortName: resolvedShortName,
          input: resolved.input,
        });
        const signature = canonicalCallSignature(
          resolved.toolName,
          candidateInput,
          getToolShortName,
        );
        const matchingAttempt = blockedAttempts.find(
          (pending) =>
            pending.releasedToolCallId === null &&
            pending.hasRemedyForLatestBlock &&
            pending.canonicalSignature === signature,
        );
        if (matchingAttempt) {
          matchingAttempt.releasedToolCallId = toolCallId;
          matchingAttempt.stepToolCallIds.push(toolCallId);
          continue;
        }
      }
    }

    if (!attemptedCall || offerIds.length === 0) continue;
    const attemptedShortName = resolveBuiltInShortName(
      attemptedCall.toolName,
      getToolShortName,
    );
    const input = withoutProxyTransportArguments({
      toolName: attemptedCall.toolName,
      shortName: attemptedShortName,
      input: attemptedCall.input,
    });
    const signature = canonicalCallSignature(
      attemptedCall.toolName,
      input,
      getToolShortName,
    );
    const reblockedAttempt = blockedAttempts.find(
      (pending) =>
        pending.releasedToolCallId === null &&
        pending.remedyToolCallIds.length > 0 &&
        pending.canonicalSignature === signature,
    );
    if (reblockedAttempt) {
      reblockedAttempt.stepToolCallIds.push(toolCallId);
      reblockedAttempt.hasRemedyForLatestBlock = false;
      reblockedAttempt.currentStageOfferIds = new Set(offerIds);
      for (const offerId of offerIds) {
        if (!blockedByOfferId.has(offerId)) {
          blockedByOfferId.set(offerId, reblockedAttempt);
        }
      }
      continue;
    }

    const pending: PendingBlockedAttempt = {
      blockedToolCallId: toolCallId,
      toolName: attemptedCall.toolName,
      input,
      canonicalSignature: signature,
      remedyToolCallIds: [],
      stepToolCallIds: [toolCallId],
      currentStageOfferIds: new Set(offerIds),
      hasRemedyForLatestBlock: false,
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
    const memberToolCallIds = uniqueStrings(attempt.stepToolCallIds);
    const target: BlockedAttemptTarget = {
      blockedToolCallId: attempt.blockedToolCallId,
      toolName: attempt.toolName,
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

type PendingBlockedAttempt = {
  blockedToolCallId: string;
  toolName: string;
  input: unknown;
  canonicalSignature: string;
  remedyToolCallIds: string[];
  stepToolCallIds: string[];
  currentStageOfferIds: ReadonlySet<string>;
  hasRemedyForLatestBlock: boolean;
  releasedToolCallId: string | null;
};

function resolveBuiltInShortName(
  toolName: string,
  getToolShortName: (name: string) => ArchestraToolShortName | null,
): ArchestraToolShortName | null {
  const direct = getToolShortName(toolName);
  if (direct) return direct;
  if (toolName.includes(MCP_SERVER_TOOL_NAME_SEPARATOR)) return null;
  const prefixed = getToolShortName(`${ARCHESTRA_TOOL_PREFIX}${toolName}`);
  if (prefixed) return prefixed;
  return BUILTIN_SHORT_NAMES.has(toolName)
    ? (toolName as ArchestraToolShortName)
    : null;
}

function canonicalCallSignature(
  toolName: string,
  input: unknown,
  getToolShortName: (name: string) => ArchestraToolShortName | null,
): string {
  const shortName = resolveBuiltInShortName(toolName, getToolShortName);
  const canonicalTool = shortName ? `builtin:${shortName}` : `mcp:${toolName}`;
  const normalizedInput =
    input === undefined || (isRecord(input) && Object.keys(input).length === 0)
      ? {}
      : input;
  return `${canonicalTool}\0${stableStringify(normalizedInput)}`;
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
  if (
    resolveBuiltInShortName(call.toolName, getToolShortName) !==
    TOOL_RUN_TOOL_SHORT_NAME
  ) {
    return { toolName, input: call.part.input };
  }
  const wrapped = call.part.input as { tool_args?: unknown } | undefined;
  const rawToolArgs = wrapped?.tool_args;
  return {
    toolName,
    input: rawToolArgs === undefined ? {} : runToolArguments(rawToolArgs),
  };
}

function remedyOfferId(input: unknown): string | null {
  if (!isRecord(input)) return null;
  return nonEmptyString(input.offer_id);
}

function getBlockedAttempt(params: {
  part: Pick<ToolUIPart | DynamicToolUIPart, "input" | "state">;
  toolName: string;
  getToolShortName: (toolName: string) => ArchestraToolShortName | null;
}): { toolName: string; input: unknown } | null {
  const { part, toolName, getToolShortName } = params;
  if (getToolShortName(toolName) !== TOOL_GET_REMEDY_PLANS_SHORT_NAME) {
    return null;
  }
  const input = part.input;
  if (!isRecord(input)) {
    return null;
  }
  const { tool, arguments: args, ruling, notice } = input;
  if (typeof tool !== "string" || tool.length === 0) return null;

  if (part.state === "input-streaming") {
    const keys = Object.keys(input);
    if (keys.indexOf("tool") === keys.length - 1) return null;
  } else if (typeof ruling !== "string" || !isRecord(notice)) {
    return null;
  }

  return { toolName: tool, input: parseNoticeArguments(args) };
}

function parseNoticeArguments(args: unknown): unknown {
  if (args === undefined || args === null) return {};
  if (typeof args !== "string") return args;
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

function collectPostCallRefusalOfferIds({
  output,
  errorText,
  resultState,
}: {
  output: unknown;
  errorText: string | undefined;
  resultState: string | undefined;
}): string[] {
  const hasErrorSignal =
    Boolean(errorText) ||
    resultState === "output-error" ||
    isFlaggedErrorOutput(output);

  if (hasExplicitRefusalMetadata(output)) {
    return uniqueStrings([
      ...structuredOfferIds(output),
      ...extractOfferIds(output),
      ...extractOfferIds(errorText),
    ]);
  }

  if (!hasErrorSignal) {
    return [];
  }

  const structured = structuredOfferIds(output);
  const guardrailsOffers = [
    ...(hasGuardrailsMarker(output) ? extractOfferIds(output) : []),
    ...(hasGuardrailsMarker(errorText) ? extractOfferIds(errorText) : []),
  ];
  return uniqueStrings([...structured, ...guardrailsOffers]);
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
  if (typeof value === "string") {
    try {
      return structuredOfferIds(JSON.parse(value));
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) {
    return uniqueStrings(value.flatMap(structuredOfferIds));
  }
  if (!isRecord(value)) return [];
  const direct = readOffersArray(value.offers);
  const structured = isRecord(value.structuredContent)
    ? readOffersArray(value.structuredContent.offers)
    : [];
  const contentOffers = Array.isArray(value.content)
    ? value.content.flatMap((item) =>
        isRecord(item) && typeof item.text === "string"
          ? structuredOfferIds(item.text)
          : [],
      )
    : [];
  return uniqueStrings([...direct, ...structured, ...contentOffers]);
}

function readOffersArray(offers: unknown): string[] {
  if (!Array.isArray(offers)) return [];
  return offers.flatMap((offer) => {
    if (!isRecord(offer)) return [];
    const id = nonEmptyString(offer.offer_id);
    return id ? [id] : [];
  });
}

function hasGuardrailsMarker(value: unknown): boolean {
  if (typeof value === "string") return value.includes("[appa]");
  if (Array.isArray(value)) return value.some(hasGuardrailsMarker);
  if (!isRecord(value)) return false;
  return Object.values(value).some(hasGuardrailsMarker);
}

function isFlaggedErrorOutput(value: unknown): boolean {
  return isRecord(value) && value.isError === true;
}

function hasExplicitRefusalMetadata(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (isRefusalRecord(value)) return true;
  return isRecord(value.structuredContent)
    ? isRefusalRecord(value.structuredContent)
    : false;
}

function isRefusalRecord(record: Record<string, unknown>): boolean {
  return (
    record.peer_read_denied === true ||
    record.decision === "deny_call" ||
    record.decision === "deny_return"
  );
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
