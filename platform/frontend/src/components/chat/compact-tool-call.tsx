"use client";

import {
  ARCHESTRA_MCP_CATALOG_ID,
  type ArchestraToolShortName,
  extractMcpExecutedAs,
  isRequiredOpenAppaToolShortName,
  parseFullToolName,
  TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
  TOOL_GET_REMEDY_PLANS_SHORT_NAME,
  TOOL_LOAD_SKILL_SHORT_NAME,
  TOOL_REQUEST_BATTERY_CREDENTIALS_SHORT_NAME,
} from "@archestra/shared";
import type { DynamicToolUIPart, ToolUIPart } from "ai";
import {
  BotIcon,
  CheckCircleIcon,
  ChevronRightIcon,
  ClockIcon,
  WebhookIcon,
} from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  SectionLabel,
  Tool,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
} from "@/components/ai-elements/tool";
import { ExecutedAsBadge } from "@/components/executed-as-badge";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import { OpenAppaIcon } from "@/components/openappa-icon";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useSession } from "@/lib/auth/auth.query";
import {
  type CompactToolState,
  getCompactToolState,
  getHumanRulingDisplay,
  getToolHeaderState,
  hasToolRequest,
  withParsedArguments,
} from "@/lib/chat/chat-tools-display.utils";
import { useArchestraMcpIdentity } from "@/lib/mcp/archestra-mcp-server";
import { cn } from "@/lib/utils/tailwind";
import { useApps } from "./apps-context";
import {
  BatteryCredentialsTool,
  parseBatteryCredentialRequest,
} from "./battery-credentials-tool";
import {
  type AppEntryRender,
  getApprovalToolDisplay,
  getToolCardTitle,
  resolveAppEntryRender,
  resolveRunToolTargetName,
} from "./chat-messages.utils";
import { HookRunChip, type HookRunChipData } from "./hook-run-chip";
import { McpAppEntryContent, McpAppEntryPill } from "./mcp-app-container";
import { useMcpTaskFor } from "./mcp-task-context";
import {
  formatElapsed,
  McpTaskStatusRow,
  useElapsedSince,
} from "./mcp-task-status";
import {
  BLOCKED_ATTEMPT_LABEL,
  getBlockedAttempt,
} from "./openappa-blocked-attempt";
import { BlockedAttemptCard } from "./openappa-blocked-attempt-card";
import {
  getOpenAppaSaveResult,
  isOpenAppaPolicyChange,
  isOpenAppaPreview,
  OpenAppaPolicyChange,
  OpenAppaPolicyCompletion,
  OpenAppaValidationCompletion,
} from "./openappa-policy-change";
import { isPolicyChangeTool } from "./openappa-policy-change.utils";
import {
  type BlockedAttemptTarget,
  collectRemedyTargetsFromCalls,
  getBlockedCircleAccessibleLabel,
  getGuardedChainGroupLabel,
  getReleasedCircleAccessibleLabel,
  getRemedyCircleAccessibleLabel,
  linearizeByGuardedChain,
  RemedyBlockedCallSection,
  RemedyTargetSubtitle,
  scrollRemedyToolCallIntoView,
  useRemedyTargetsContext,
} from "./openappa-remedy-target";
import {
  PreviewedChangeReview,
  proposalApprovalText,
  usePinnedPreviewToolCallIds,
  usePreviewedChange,
} from "./previewed-policy-change";
import { withoutProxyTransportArguments } from "./proxy-transport-arguments";
import { RuntimeCredentialSetupTool } from "./runtime-credential-setup-tool";
import { getSkillPillDisplay, SkillPill } from "./skill-pill";
import { ToolErrorLogsButton } from "./tool-error-logs-button";
import type { ToolIconMap } from "./tool-icon-map";
import { ToolStatusRow } from "./tool-status-row";

type CompactToolEntry = {
  kind: "tool";
  key: string;
  toolName: string;
  part: ToolUIPart | DynamicToolUIPart;
  toolResultPart: ToolUIPart | DynamicToolUIPart | null;
  errorText: string | undefined;
  /** A delegation call's surfaced subagent tool calls, rendered between its
   * Request and Result once the circle is expanded. */
  nestedToolCalls?: React.ReactNode;
};

type CompactAppEntry = {
  /** An MCP-App-rendering call: app pill in the row, app content below it. */
  kind: "app";
  key: string;
  toolName: string;
  part: ToolUIPart | DynamicToolUIPart;
  toolResultPart: ToolUIPart | DynamicToolUIPart | null;
  errorText: string | undefined;
  /** Never set for app entries; present so ExpandedToolCard can take either. */
  nestedToolCalls?: React.ReactNode;
};

type CompactHookEntry = {
  kind: "hook";
  key: string;
  data: HookRunChipData;
};

type CompactEntry = CompactToolEntry | CompactAppEntry | CompactHookEntry;

/**
 * Conversation-level context an app entry needs to mount its runtime. Absent
 * (e.g. in subagent rows), app entries degrade to plain tool circles.
 */
type CompactAppContext = {
  agentId?: string;
  earlyToolUiStarts?: Record<
    string,
    {
      uiResourceUri: string;
      html?: string;
      csp?: { connectDomains?: string[]; resourceDomains?: string[] };
      permissions?: {
        camera?: boolean;
        microphone?: boolean;
        geolocation?: boolean;
        clipboardWrite?: boolean;
      };
      toolName?: string;
    }
  >;
  onSendMessage?: (text: string) => void;
};

function CompactCircle({
  toolName,
  toolCallId,
  state,
  stateLabel,
  isExpanded,
  isExpandable = true,
  onClick,
  icon,
  catalogId,
  isGuardrailsTool = false,
  accessibleLabel,
  remedyTarget,
  isExecuteRemedyPlan = false,
  isRemedyLinked = false,
  showIsolatedLinkRing = false,
  onRemedyActiveChange,
}: {
  toolName: string;
  toolCallId?: string;
  /** A call to one of the Guardrails runtime's own tools. */
  isGuardrailsTool?: boolean;
  state: CompactToolState;
  /** Displays specific status text, such as a user review decision. */
  stateLabel?: string;
  isExpanded: boolean;
  isExpandable?: boolean;
  onClick: () => void;
  icon?: string | null;
  catalogId?: string;
  accessibleLabel?: string;
  remedyTarget?: BlockedAttemptTarget;
  isExecuteRemedyPlan?: boolean;
  isRemedyLinked?: boolean;
  showIsolatedLinkRing?: boolean;
  onRemedyActiveChange?: (toolCallId: string, active: boolean) => void;
}) {
  // A call that detached into a background task reads as running, but is worth
  // distinguishing: it is no longer bounded by the usual wait, and it can be
  // cancelled from the expanded card.
  const { task, isQueued: waitsForItsTurn } = useMcpTaskFor(toolCallId);
  // A call a background task still runs outlives its turn, so the turn's end
  // does not make it a stopped call.
  const isWorkingTask =
    task?.status === "working" &&
    (state === "running" || state === "cancelled");
  // A cancelled task still reports a tool result, so the underlying state
  // reads as completed. It wasn't - the user stopped it.
  const isCancelled =
    task?.status === "cancelled" || (state === "cancelled" && !isWorkingTask);
  // A server runs a few calls at a time. The rest of a batch waits, and must
  // not read as running while it does. A waiting call can become a background
  // task before it starts (the task's clock covers the wait): it still waits.
  const isQueued = waitsForItsTurn && state === "running";
  const isBackground = isWorkingTask && !isQueued;
  const elapsed = useElapsedSince(task?.startedAt ?? 0, Boolean(isBackground));
  const interactionRef = useRef({ hover: false, focus: false });
  const stateSuffix = isCancelled
    ? " (cancelled)"
    : isBackground
      ? " (running in the background)"
      : isQueued
        ? " (queued)"
        : stateLabel
          ? ` (${stateLabel.toLowerCase()})`
          : state === "approval-requested"
            ? " (approval required)"
            : state === "running"
              ? " (running)"
              : state === "error"
                ? " (error)"
                : state === "denied"
                  ? " (denied)"
                  : "";
  const label =
    getToolCardTitle(toolName) ??
    parseFullToolName(toolName).toolName.replace(/_/g, " ");
  const accessibleName = `${accessibleLabel ?? label}${stateSuffix}`;

  useEffect(() => {
    if (!toolCallId || !remedyTarget || !onRemedyActiveChange) return;
    onRemedyActiveChange(toolCallId, isExpanded);
    return () => onRemedyActiveChange(toolCallId, false);
  }, [toolCallId, remedyTarget, isExpanded, onRemedyActiveChange]);

  const setInteraction = (kind: "hover" | "focus", active: boolean) => {
    interactionRef.current[kind] = active;
    if (toolCallId && remedyTarget) {
      onRemedyActiveChange?.(
        toolCallId,
        interactionRef.current.hover ||
          interactionRef.current.focus ||
          isExpanded,
      );
    }
  };

  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <UnstyledButton
            type="button"
            onClick={onClick}
            disabled={!isExpandable}
            aria-label={accessibleName}
            aria-expanded={isExpandable ? isExpanded : undefined}
            data-remedy-linked={isRemedyLinked ? "true" : undefined}
            onMouseEnter={() => setInteraction("hover", true)}
            onMouseLeave={() => setInteraction("hover", false)}
            onFocus={() => setInteraction("focus", true)}
            onBlur={() => setInteraction("focus", false)}
            className={cn(
              "relative inline-flex items-center justify-center size-8 rounded-full border transition-all motion-reduce:transition-none",
              isExpandable &&
                "hover:bg-accent hover:border-accent-foreground/20",
              !isExpandable && "cursor-default",
              isExpanded
                ? "bg-accent border-accent-foreground/25 ring-2 ring-primary/25"
                : "bg-background",
              isRemedyLinked &&
                (showIsolatedLinkRing
                  ? "border-orange-500/60 bg-orange-500/10 ring-2 ring-orange-500/45 dark:border-orange-400/60 dark:bg-orange-400/15 dark:ring-orange-400/45"
                  : "border-orange-500/35 dark:border-orange-400/35"),
            )}
          >
            {isGuardrailsTool ? (
              <OpenAppaIcon className="size-4" />
            ) : icon || catalogId ? (
              <McpCatalogIcon icon={icon} catalogId={catalogId} size={16} />
            ) : (
              <BotIcon className="size-3.5 text-muted-foreground" />
            )}
            <span
              className={cn(
                "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full border-2 border-background",
                isCancelled && "bg-muted-foreground",
                !isCancelled && state === "completed" && "bg-green-500",
                !isCancelled &&
                  state === "approval-requested" &&
                  "bg-amber-500 animate-pulse",
                !isCancelled && isBackground && "bg-amber-500 animate-pulse",
                !isCancelled && isQueued && "bg-blue-500/40",
                !isCancelled &&
                  !isBackground &&
                  !isQueued &&
                  state === "running" &&
                  "bg-blue-500 animate-pulse",
                !isCancelled && state === "error" && "bg-destructive",
                !isCancelled && state === "denied" && "bg-orange-500",
              )}
            />
          </UnstyledButton>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-xs">
          <span>{label}</span>
          {isCancelled ? (
            <span>{" (cancelled)"}</span>
          ) : isBackground ? (
            <span>{` (running in the background · ${formatElapsed(elapsed)})`}</span>
          ) : isQueued ? (
            <span>{" (queued)"}</span>
          ) : stateLabel ? (
            <span>{` (${stateLabel.toLowerCase()})`}</span>
          ) : state === "approval-requested" ? (
            <span>{" (approval required)"}</span>
          ) : state === "running" ? (
            <span>{" (running)"}</span>
          ) : state === "error" ? (
            <span>{" (error)"}</span>
          ) : state === "denied" ? (
            <span>{" (denied)"}</span>
          ) : null}
          {isExecuteRemedyPlan && remedyTarget ? (
            <div className="mt-0.5 flex max-w-72 items-center gap-1 text-[11px] text-muted-foreground">
              <span>For</span>
              <span className="min-w-0 truncate font-mono text-foreground/90">
                {remedyTarget.conciseArgSummary
                  ? `${remedyTarget.circleLabel} · ${remedyTarget.conciseArgSummary}`
                  : remedyTarget.circleLabel}
              </span>
            </div>
          ) : remedyTarget?.conciseArgSummary ? (
            <div className="mt-0.5 max-w-72 truncate font-mono text-[11px] text-muted-foreground">
              <span>{remedyTarget.conciseArgSummary}</span>
            </div>
          ) : null}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/**
 * Quiet inline marker for `archestra__load_skill` activation calls (no path).
 * External MCP qualifiers are collapsed to a human Skill name; the source is
 * retained in the tooltip. File reads remain normal tool circles (#6184).
 */
function ToolCallSkillPill({
  toolName,
  skillName,
  state,
}: {
  toolName: string;
  skillName: string | null;
  state: CompactToolState;
}) {
  const display = getSkillPillDisplay(skillName);
  const tooltipLabel = (() => {
    if (!display.name) return "Loading skill";
    const target = display.source
      ? `${display.name} from ${display.source}`
      : display.name;
    if (state === "approval-requested")
      return `Approval required for ${target}`;
    if (state === "running") return `Loading ${target}`;
    if (state === "error") return `Failed to load ${target}`;
    if (state === "denied") return `Access denied for ${target}`;
    return target;
  })();

  const pill = (
    <SkillPill
      skillName={skillName}
      data-tool-name={toolName}
      role="status"
      aria-label={tooltipLabel}
      tabIndex={display.source ? 0 : undefined}
      showNativeTitle={false}
    >
      {state === "running" ||
      state === "approval-requested" ||
      state === "error" ? (
        <span
          className={cn(
            "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full border-2 border-background",
            state === "running" && "bg-blue-500 animate-pulse",
            state === "approval-requested" && "bg-amber-500 animate-pulse",
            state === "error" && "bg-destructive",
          )}
        />
      ) : null}
    </SkillPill>
  );
  // The pill already shows the name; a tooltip only helps when it says more.
  if (tooltipLabel === display.name) return pill;
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>{pill}</TooltipTrigger>
        <TooltipContent side="top" className="text-xs">
          {tooltipLabel}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/**
 * Compact circle for a hook run, visually matching CompactCircle: webhook icon
 * in a bordered circle with an outcome dot (green proceeded, orange blocked,
 * red error / timeout). Clicking expands the full HookRunChip card below the
 * row, exactly like a tool circle expands its tool card.
 */
function HookCircle({
  data,
  isExpanded,
  isExpandable = true,
  onClick,
}: {
  data: HookRunChipData;
  isExpanded: boolean;
  isExpandable?: boolean;
  onClick: () => void;
}) {
  const outcome = data.outcome ?? "";
  const tooltip = [
    data.hookEventName,
    data.fileName,
    outcome ? `(${outcome})` : null,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <UnstyledButton
            type="button"
            onClick={onClick}
            disabled={!isExpandable}
            className={cn(
              "relative inline-flex items-center justify-center size-8 rounded-full border transition-all",
              isExpandable &&
                "hover:bg-accent hover:border-accent-foreground/20",
              !isExpandable && "cursor-default",
              isExpanded
                ? "bg-accent border-accent-foreground/20 ring-2 ring-primary/20"
                : "bg-background",
            )}
            aria-label="Show hook run details"
            aria-expanded={isExpandable ? isExpanded : undefined}
          >
            <WebhookIcon className="size-3.5 text-muted-foreground" />
            <span
              className={cn(
                "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full border-2 border-background",
                outcome === "proceeded" && "bg-green-500",
                outcome === "blocked" && "bg-orange-500",
                (outcome === "error" || outcome === "timeout") &&
                  "bg-destructive",
              )}
            />
          </UnstyledButton>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-xs">
          {tooltip}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/**
 * Finds the key of the latest Guardrails policy preview or save entry across a
 * sequence of compact entries, so only the newest one in a message auto-opens.
 */
export function findLatestPolicyChangeKey(params: {
  entries: ReadonlyArray<CompactEntry>;
  getToolShortName: (toolName: string) => ArchestraToolShortName | null;
}): string | undefined {
  const { entries, getToolShortName } = params;
  return entries.findLast((entry) => {
    if (entry.kind === "hook") return false;
    const shortName = getToolShortName(
      resolveRunToolTargetName(entry.part, entry.toolName, {
        getToolShortName,
      }),
    );
    const output = entry.toolResultPart?.output ?? entry.part.output;
    return (
      !entry.errorText &&
      (getOpenAppaSaveResult({ shortName, output }) !== null ||
        isOpenAppaPreview({ shortName, output, input: entry.part.input }))
    );
  })?.key;
}

export function CompactToolGroup({
  tools,
  toolIconMap,
  canExpandToolCalls = true,
  onToolApprovalResponse,
  appContext,
  turnActive = false,
  autoOpenPolicyKey,
  renderAuthCard,
  onBeforeToggle,
}: {
  tools: CompactEntry[];
  /** The row's turn is still running, so a call without a result reads as running. */
  turnActive?: boolean;
  toolIconMap?: ToolIconMap;
  canExpandToolCalls?: boolean;
  onToolApprovalResponse?: (params: {
    id: string;
    approved: boolean;
    reason?: string;
  }) => void;
  appContext?: CompactAppContext;
  /**
   * Message-wide key of the latest policy preview/save entry that should
   * auto-open. When omitted, defaults to the latest policy change in this row.
   */
  autoOpenPolicyKey?: string | null;
  /**
   * Renders an inline authentication or no-device setup card directly under
   * the circle row when a tool call requires user action.
   */
  renderAuthCard?: (params: {
    toolName: string;
    part: ToolUIPart | DynamicToolUIPart;
    toolResultPart: ToolUIPart | DynamicToolUIPart | null;
    errorText: string | undefined;
  }) => React.ReactNode;
  /**
   * Called when a circle is clicked, before its card opens or closes. The
   * chat uses it to stop following its own bottom, so the row stays put.
   */
  onBeforeToggle?: () => void;
}) {
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [dismissedApprovalKeys, setDismissedApprovalKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [dismissedPinnedPreviewKeys, setDismissedPinnedPreviewKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const { isToolName, getToolShortName } = useArchestraMcpIdentity();
  const { isAppOpen, toggleAppOpen, portalTarget } = useApps();
  const pinnedPreviewToolCallIds = usePinnedPreviewToolCallIds();
  // The latest proposed or saved Guardrails change opens its circle once, so
  // the diff or the save result shows without a click; a circle the user
  // picked is left alone. It opens for every reader, also one who cannot
  // open tool calls: a change the person is asked to approve is theirs to
  // see, not a detail of how the agent worked.
  const userToggledRef = useRef(false);
  const autoOpenedRef = useRef(new Set<string>());
  const remedyContext = useRemedyTargetsContext();
  const [localActiveToolCallIds, setLocalActiveToolCallIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [localOpenRequest, setLocalOpenRequest] = useState<{
    toolCallId: string;
    sourceToolCallId?: string;
    nonce: number;
  } | null>(null);
  const localRemedyTargets = useMemo(
    () =>
      collectRemedyTargetsFromCalls(
        tools.flatMap((entry) => (entry.kind === "hook" ? [] : [entry])),
        getToolShortName,
      ),
    [tools, getToolShortName],
  );
  const remedyTargets = remedyContext?.targets ?? localRemedyTargets;
  const activeToolCallIds =
    remedyContext?.activeToolCallIds ?? localActiveToolCallIds;
  const contextSetToolCallActive = remedyContext?.setToolCallActive;
  const handleRemedyActiveChange = useCallback(
    (toolCallId: string, active: boolean) => {
      if (contextSetToolCallActive) {
        contextSetToolCallActive(toolCallId, active);
        return;
      }
      setLocalActiveToolCallIds((current) => {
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
    [contextSetToolCallActive],
  );
  const contextOpenToolCall = remedyContext?.openToolCall;
  const openToolCall = useCallback(
    (toolCallId: string, sourceToolCallId?: string) => {
      if (contextOpenToolCall) {
        contextOpenToolCall(toolCallId, sourceToolCallId);
        return;
      }
      setLocalOpenRequest((current) => ({
        toolCallId,
        sourceToolCallId,
        nonce: (current?.nonce ?? 0) + 1,
      }));
    },
    [contextOpenToolCall],
  );
  const openRequest = remedyContext?.openRequest ?? localOpenRequest;
  const handledOpenRequestRef = useRef(0);
  const hasRemedyProvider = remedyContext !== null;
  useEffect(() => {
    if (!openRequest || handledOpenRequestRef.current === openRequest.nonce) {
      return;
    }
    handledOpenRequestRef.current = openRequest.nonce;
    const match = tools.find(
      (entry) =>
        entry.kind !== "hook" &&
        entry.part.toolCallId === openRequest.toolCallId,
    );
    if (!match) {
      if (hasRemedyProvider) setExpandedKey(null);
      return;
    }
    if (!canExpandToolCalls) return;
    userToggledRef.current = true;
    setDismissedApprovalKeys(new Set());
    setDismissedPinnedPreviewKeys(new Set());
    setExpandedKey(match.key);
    onBeforeToggle?.();
    scrollRemedyToolCallIntoView(openRequest.toolCallId);
  }, [
    openRequest,
    tools,
    canExpandToolCalls,
    hasRemedyProvider,
    onBeforeToggle,
  ]);
  const policyChangeKey =
    autoOpenPolicyKey !== undefined
      ? autoOpenPolicyKey &&
        tools.some((entry) => entry.key === autoOpenPolicyKey)
        ? autoOpenPolicyKey
        : undefined
      : findLatestPolicyChangeKey({ entries: tools, getToolShortName });
  useEffect(() => {
    if (!policyChangeKey) {
      if (autoOpenPolicyKey !== undefined && !userToggledRef.current) {
        setExpandedKey((prev) =>
          prev && autoOpenedRef.current.has(prev) ? null : prev,
        );
      }
      return;
    }
    if (autoOpenedRef.current.has(policyChangeKey)) return;
    autoOpenedRef.current.add(policyChangeKey);
    if (!userToggledRef.current) setExpandedKey(policyChangeKey);
  }, [policyChangeKey, autoOpenPolicyKey]);

  // Tool calls waiting on user approval stay open directly under their circles,
  // even alongside an auto-opened policy diff preview in the same row and even
  // for viewers who cannot expand ordinary tool calls.
  const approvalPendingKeys = new Set(
    tools.filter(isApprovalPendingEntry).map((entry) => entry.key),
  );
  // Previews still referenced by an unresolved proposal ("The change previewed
  // above") stay open even when a newer preview arrives in this or a later row.
  const pinnedPreviewKeys = new Set(
    tools
      .filter(
        (entry) =>
          entry.kind !== "hook" &&
          entry.part.toolCallId !== undefined &&
          pinnedPreviewToolCallIds.has(entry.part.toolCallId),
      )
      .map((entry) => entry.key),
  );

  const isEntryExpanded = (key: string) =>
    approvalPendingKeys.has(key)
      ? !dismissedApprovalKeys.has(key)
      : pinnedPreviewKeys.has(key)
        ? !dismissedPinnedPreviewKeys.has(key)
        : expandedKey === key;

  const handleToggle = (key: string) => {
    onBeforeToggle?.();
    if (approvalPendingKeys.has(key)) {
      setDismissedApprovalKeys((prev) => {
        const next = new Set(prev);
        if (next.has(key)) {
          next.delete(key);
        } else {
          next.add(key);
        }
        return next;
      });
      return;
    }
    if (!canExpandToolCalls) return;
    userToggledRef.current = true;
    if (pinnedPreviewKeys.has(key)) {
      setDismissedPinnedPreviewKeys((prev) => {
        const next = new Set(prev);
        if (next.has(key)) {
          next.delete(key);
        } else {
          next.add(key);
        }
        return next;
      });
      setExpandedKey((prev) => (prev === key ? null : prev));
      return;
    }
    // Expanding a tool card collapses any inline app open in this row — the
    // mirror of an app pill collapsing an expanded tool card, so only one
    // thing unfolds under the row at a time. Panel-hosted apps are untouched
    // (nothing is expanded inline while the panel hosts).
    if (expandedKey !== key && !portalTarget) {
      for (const entry of tools) {
        if (
          entry.kind === "app" &&
          entry.part.toolCallId &&
          isAppOpen(entry.part.toolCallId)
        ) {
          toggleAppOpen(entry.part.toolCallId);
        }
      }
    }
    setExpandedKey((prev) => (prev === key ? null : key));
  };

  const authCards = renderAuthCard
    ? tools.flatMap((entry) => {
        if (entry.kind === "hook") return [];
        const card = renderAuthCard(entry);
        return card ? [{ key: entry.key, card }] : [];
      })
    : [];

  // Resolve each app entry's render once: the pill needs the app identity, the
  // content below the row needs the full mount props. A `null` render (e.g. a
  // still-streaming scaffold/edit call) degrades to a plain tool circle.
  const appRenders = new Map<string, AppEntryRender>();
  if (appContext?.agentId) {
    for (const entry of tools) {
      if (entry.kind !== "app") continue;
      const render = resolveAppEntryRender({
        part: entry.part,
        toolResultPart: entry.toolResultPart,
        early: entry.part.toolCallId
          ? appContext.earlyToolUiStarts?.[entry.part.toolCallId]
          : undefined,
        getToolShortName,
      });
      if (render) appRenders.set(entry.key, render);
    }
  }

  const isSkillActivationPill = (entry: CompactEntry): boolean => {
    if (entry.kind !== "tool") return false;
    const state = getCompactToolState({
      part: entry.part,
      toolResultPart: entry.toolResultPart,
      turnActive,
    });
    if (
      getToolShortName(entry.toolName) !== TOOL_LOAD_SKILL_SHORT_NAME ||
      state === "approval-requested"
    ) {
      return false;
    }
    const input = (entry.part.input ?? {}) as { path?: unknown };
    return !(typeof input.path === "string" && input.path.length > 0);
  };

  const segments = linearizeByGuardedChain(
    tools,
    (entry) => {
      if (entry.kind === "hook") return undefined;
      if (entry.kind === "app" && appRenders.has(entry.key)) return undefined;
      if (isSkillActivationPill(entry)) return undefined;
      return entry.part.toolCallId;
    },
    remedyTargets,
  );
  const visualTools = segments.flatMap((segment) =>
    segment.kind === "chain" ? segment.items : [segment.item],
  );
  const openEntries = visualTools.filter((entry) => isEntryExpanded(entry.key));

  const circleIconProps = (displayToolName: string) => {
    const iconInfo = toolIconMap?.get(displayToolName);
    return {
      icon: iconInfo?.icon,
      catalogId:
        iconInfo?.catalogId ??
        (isToolName(displayToolName) ? ARCHESTRA_MCP_CATALOG_ID : undefined),
    };
  };

  const chainRowCounts = new Map<string, number>();
  for (const segment of segments) {
    if (segment.kind === "chain") {
      chainRowCounts.set(segment.chain.chainId, segment.items.length);
    }
  }

  const remedyCircleProps = (entry: CompactToolEntry | CompactAppEntry) => {
    const toolCallId = entry.part.toolCallId;
    if (!toolCallId) return {};
    const chain = remedyTargets.byMemberToolCallId.get(toolCallId);
    if (!chain) return {};
    const isExecuteRemedyPlan =
      remedyTargets.byRemedyToolCallId.has(toolCallId);
    const isBlockedAttempt = remedyTargets.byBlockedToolCallId.has(toolCallId);
    const otherMemberIds = chain.memberToolCallIds.filter(
      (memberId) => memberId !== toolCallId,
    );
    const accessibleLabel = isExecuteRemedyPlan
      ? getRemedyCircleAccessibleLabel(chain)
      : isBlockedAttempt
        ? getBlockedCircleAccessibleLabel(chain)
        : getReleasedCircleAccessibleLabel(chain);
    const rowCount = chainRowCounts.get(chain.chainId) ?? 1;
    return {
      remedyTarget: chain,
      isExecuteRemedyPlan,
      accessibleLabel: accessibleLabel ?? undefined,
      isRemedyLinked: [...activeToolCallIds].some((activeId) =>
        otherMemberIds.includes(activeId),
      ),
      showIsolatedLinkRing: rowCount <= 1,
      onRemedyActiveChange: handleRemedyActiveChange,
    };
  };

  const renderToolEntry = (entry: CompactEntry) => {
    const entryExpanded = isEntryExpanded(entry.key);
    const entryExpandable =
      canExpandToolCalls || approvalPendingKeys.has(entry.key);

    if (entry.kind === "hook") {
      return (
        <HookCircle
          key={entry.key}
          data={entry.data}
          isExpanded={entryExpanded}
          isExpandable={canExpandToolCalls}
          onClick={() => handleToggle(entry.key)}
        />
      );
    }
    const state = getCompactToolState({
      part: entry.part,
      toolResultPart: entry.toolResultPart,
      turnActive,
    });
    if (entry.kind === "app") {
      const render = appRenders.get(entry.key);
      if (!render) {
        // No render to mount (still streaming, or no agent context):
        // a regular circle that expands the tool details.
        const displayToolName = resolveRunToolTargetName(
          entry.part,
          entry.toolName,
          { getToolShortName },
        );
        const iconProps = circleIconProps(displayToolName);
        return (
          <CompactCircle
            key={entry.key}
            toolName={displayToolName}
            toolCallId={entry.part.toolCallId}
            state={state}
            isExpanded={entryExpanded}
            isExpandable={entryExpandable}
            onClick={() => handleToggle(entry.key)}
            {...iconProps}
            {...remedyCircleProps(entry)}
          />
        );
      }
      // The pill resolves its own icon from the app it names — this row
      // deliberately passes none, because the app pill identifies the
      // APP, not the serving MCP catalog.
      return (
        <McpAppEntryPill
          key={entry.key}
          appId={render.appId}
          appName={render.appName}
          toolName={render.mcpAppToolName}
          toolCallId={entry.part.toolCallId}
          state={state}
          // Opening an app collapses an expanded tool-call card so only
          // one thing unfolds under the row at a time.
          onClick={() => setExpandedKey(null)}
        />
      );
    }
    if (
      getToolShortName(entry.toolName) === TOOL_LOAD_SKILL_SHORT_NAME &&
      state !== "approval-requested"
    ) {
      const input = (entry.part.input ?? {}) as {
        name?: unknown;
        path?: unknown;
      };
      // A `load_skill` call with a `path` reads a bundled file from an
      // already-loaded skill — a sub-action, not a new skill trigger.
      // Only activation calls (no path) get the "Skill:" pill; file reads
      // fall through to the normal tool circle below (#6184).
      const skillPath =
        typeof input.path === "string" && input.path.length > 0
          ? input.path
          : null;
      if (!skillPath) {
        const skillName =
          typeof input.name === "string" && input.name.length > 0
            ? input.name
            : null;
        return (
          <ToolCallSkillPill
            key={entry.key}
            toolName={entry.toolName}
            skillName={skillName}
            state={state}
          />
        );
      }
    }
    // A run_tool dispatch belongs visually to its *target* tool: unwrap
    // so the circle shows the underlying MCP server's icon (and tooltip
    // name) instead of the generic Archestra built-in icon. Approval
    // prompts also fall back to the raw short name so branded prefixes
    // unwrap before identity data resolves.
    // A denial notice stands for the call the model tried, which the
    // policy blocked: one circle, under that tool's name and icon. It
    // reads as blocked once the notice call has delivered the ruling.
    const blockedAttempt = getBlockedAttempt({
      part: entry.part,
      toolName: entry.toolName,
      getToolShortName,
    });
    const isBlocked = blockedAttempt !== null && state === "completed";
    const displayToolName = blockedAttempt
      ? blockedAttempt.toolName
      : state === "approval-requested"
        ? getApprovalToolDisplay({
            toolName: entry.toolName,
            input: entry.part.input,
            isApprovalRequested: true,
            getToolShortName,
          }).toolName
        : resolveRunToolTargetName(entry.part, entry.toolName, {
            getToolShortName,
          });
    const iconInfo = toolIconMap?.get(displayToolName);
    const fallbackCatalogId =
      iconInfo?.catalogId ??
      (isToolName(displayToolName) ? ARCHESTRA_MCP_CATALOG_ID : undefined);
    return (
      <CompactCircle
        key={entry.key}
        toolName={displayToolName}
        toolCallId={entry.part.toolCallId}
        state={isBlocked ? "denied" : state}
        stateLabel={
          isBlocked
            ? BLOCKED_ATTEMPT_LABEL
            : getHumanRulingDisplay({
                part: entry.part,
                toolResultPart: entry.toolResultPart,
              })?.label
        }
        isExpanded={entryExpanded}
        isExpandable={entryExpandable}
        onClick={() => handleToggle(entry.key)}
        icon={iconInfo?.icon}
        catalogId={fallbackCatalogId}
        isGuardrailsTool={
          (getToolShortName(displayToolName) ?? displayToolName) ===
            TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME ||
          isRequiredOpenAppaToolShortName(
            getToolShortName(displayToolName) ?? "",
          )
        }
        {...remedyCircleProps(entry)}
      />
    );
  };

  return (
    <div className="mb-4">
      <div className="flex flex-wrap gap-1.5 items-center">
        {segments.map((segment) => {
          if (segment.kind === "standalone") {
            return renderToolEntry(segment.item);
          }
          const { chain, items } = segment;
          if (items.length <= 1 && chain.memberToolCallIds.length <= 1) {
            return items.map((entry) => renderToolEntry(entry));
          }
          const isChainActive = chain.memberToolCallIds.some((id) =>
            activeToolCallIds.has(id),
          );
          return (
            <fieldset
              key={`chain-${chain.chainId}`}
              aria-label={getGuardedChainGroupLabel(chain)}
              data-testid="guarded-call-chain"
              data-chain-active={isChainActive ? "true" : undefined}
              className={cn(
                "m-0 inline-flex min-w-0 items-center rounded-full border p-0.5 transition-colors motion-reduce:transition-none",
                isChainActive
                  ? "border-orange-500/50 bg-orange-500/[0.08] dark:border-orange-400/50 dark:bg-orange-400/[0.10]"
                  : "border-border/80 bg-muted/35",
              )}
            >
              {items.map((entry, idx) => (
                <Fragment key={entry.key}>
                  {idx > 0 ? (
                    <ChevronRightIcon
                      aria-hidden="true"
                      className={cn(
                        "mx-0.5 size-3 shrink-0 transition-colors motion-reduce:transition-none",
                        isChainActive
                          ? "text-orange-600/80 dark:text-orange-300/80"
                          : "text-muted-foreground/55",
                      )}
                    />
                  ) : null}
                  {renderToolEntry(entry)}
                </Fragment>
              ))}
            </fieldset>
          );
        })}
      </div>
      {tools.map((entry) => {
        if (entry.kind === "hook" || entry.errorText) return null;
        const name = resolveRunToolTargetName(entry.part, entry.toolName, {
          getToolShortName,
        });
        if (
          getToolShortName(name) !== "request_runtime_credential_setup" ||
          (entry.part.state !== "output-available" && !entry.toolResultPart)
        )
          return null;
        return (
          <RuntimeCredentialSetupTool
            key={entry.key}
            ready
            toolCallId={entry.part.toolCallId}
            onSendMessage={appContext?.onSendMessage}
          />
        );
      })}
      {tools.map((entry) => {
        if (entry.kind === "hook" || entry.errorText) return null;
        const name = resolveRunToolTargetName(entry.part, entry.toolName, {
          getToolShortName,
        });
        const request =
          getToolShortName(name) === TOOL_REQUEST_BATTERY_CREDENTIALS_SHORT_NAME
            ? parseBatteryCredentialRequest(
                entry.toolResultPart?.output ?? entry.part.output,
              )
            : null;
        if (!request) return null;
        return (
          <BatteryCredentialsTool
            key={entry.key}
            request={request}
            toolCallId={entry.part.toolCallId}
            onSendMessage={appContext?.onSendMessage}
          />
        );
      })}
      {authCards.length > 0 && (
        <div className="mt-2 flex flex-col gap-2">
          {authCards.map(({ key, card }) => (
            <div key={key}>{card}</div>
          ))}
        </div>
      )}
      {openEntries.length > 0 && (
        <div className="mt-2 flex flex-col gap-2">
          {openEntries.map((entry) => {
            if (entry.kind === "hook") {
              return (
                <HookRunChip
                  key={entry.key}
                  data={entry.data}
                  defaultOpen
                  className="mb-0"
                />
              );
            }
            // A denial notice opens as the call it blocked.
            const blockedAttempt = getBlockedAttempt({
              part: entry.part,
              toolName: entry.toolName,
              getToolShortName,
            });
            const toolCallId = entry.part.toolCallId;
            const blockedTarget = toolCallId
              ? remedyTargets.byBlockedToolCallId.get(toolCallId)
              : undefined;
            const remedyTarget = toolCallId
              ? remedyTargets.byRemedyToolCallId.get(toolCallId)
              : undefined;
            const navigationSource =
              openRequest?.toolCallId === toolCallId
                ? openRequest.sourceToolCallId
                : undefined;
            const returnRemedyToolCallId =
              navigationSource &&
              blockedTarget?.remedyToolCallIds.includes(navigationSource)
                ? navigationSource
                : blockedTarget?.remedyToolCallIds[0];
            return blockedAttempt ? (
              <BlockedAttemptCard
                key={entry.key}
                attempt={blockedAttempt}
                notice={entry}
                turnActive={turnActive}
                className="mb-0"
                actionButton={
                  canExpandToolCalls && returnRemedyToolCallId ? (
                    <Button
                      type="button"
                      variant="link"
                      size="xs"
                      className="h-auto px-0"
                      onClick={() =>
                        openToolCall(returnRemedyToolCallId, toolCallId)
                      }
                    >
                      <span>Show remedy</span>
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <ExpandedToolCard
                key={entry.key}
                tool={entry}
                turnActive={turnActive}
                onToolApprovalResponse={onToolApprovalResponse}
                remedyTarget={remedyTarget}
                toolIconMap={toolIconMap}
                onShowBlockedCall={
                  canExpandToolCalls && remedyTarget
                    ? () =>
                        openToolCall(remedyTarget.blockedToolCallId, toolCallId)
                    : undefined
                }
              />
            );
          })}
        </div>
      )}
      {appContext?.agentId
        ? tools.map((entry) => {
            if (entry.kind !== "app") return null;
            const render = appRenders.get(entry.key);
            if (!render) return null;
            const early = entry.part.toolCallId
              ? appContext.earlyToolUiStarts?.[entry.part.toolCallId]
              : undefined;
            return (
              <McpAppEntryContent
                key={entry.key}
                uiResourceUri={render.uiResourceUri}
                appId={render.appId}
                mcpServerId={render.mcpServerId}
                appName={render.appName}
                appVersion={render.appVersion}
                agentId={appContext.agentId as string}
                toolName={render.mcpAppToolName}
                toolCallId={entry.part.toolCallId}
                toolInput={render.toolInput}
                rawOutput={render.rawOutput}
                preloadedResource={
                  early?.html
                    ? {
                        html: early.html,
                        csp: early.csp,
                        permissions: early.permissions,
                      }
                    : undefined
                }
                // Surfaced only when the app renders nothing to display, so the
                // call stays inspectable instead of the section going blank.
                toolDetails={
                  <ExpandedToolCard
                    tool={entry}
                    turnActive={turnActive}
                    onToolApprovalResponse={onToolApprovalResponse}
                  />
                }
                onSendMessage={appContext.onSendMessage}
              />
            );
          })
        : null}
    </div>
  );
}

/** Whether an entry is waiting on a user approval decision. */
function isApprovalPendingEntry(entry: CompactEntry): boolean {
  if (entry.kind === "hook") return false;
  return !entry.toolResultPart && entry.part.state === "approval-requested";
}

function ExpandedToolCard({
  tool,
  turnActive,
  onToolApprovalResponse,
  remedyTarget,
  toolIconMap,
  onShowBlockedCall,
}: {
  tool: CompactToolEntry | CompactAppEntry;
  /** The call's turn is still running. */
  turnActive: boolean;
  onToolApprovalResponse?: (params: {
    id: string;
    approved: boolean;
    reason?: string;
  }) => void;
  remedyTarget?: BlockedAttemptTarget;
  toolIconMap?: ToolIconMap;
  onShowBlockedCall?: () => void;
}) {
  const { part, toolResultPart, errorText, toolName, nestedToolCalls } = tool;
  const { data: session } = useSession();
  const { getToolShortName } = useArchestraMcpIdentity();
  const toolShortName = getToolShortName(toolName);
  const {
    task,
    cancel: cancelTask,
    isCancelling: isCancellingTask,
    isQueued,
  } = useMcpTaskFor(part.toolCallId);
  const isApprovalRequested = part.state === "approval-requested";
  const approvalDisplay = getApprovalToolDisplay({
    toolName,
    input: part.input,
    isApprovalRequested,
    getToolShortName,
  });
  const displayToolName = approvalDisplay.toolName;
  const displayShortName = getToolShortName(displayToolName);
  const policyOutput = toolResultPart?.output ?? part.output;
  const resolvedPolicyToolName = resolveRunToolTargetName(part, toolName, {
    getToolShortName,
  });
  const policyToolName = parseFullToolName(resolvedPolicyToolName).toolName;
  const validationChange = [
    "preview_guardrails_validation_change",
    "update_guardrails_validation",
  ].includes(getToolShortName(resolvedPolicyToolName) ?? "");
  // A save reports its result in one line, not the diff it saved.
  const saveResult = errorText
    ? null
    : getOpenAppaSaveResult({
        shortName: getToolShortName(resolvedPolicyToolName),
        output: policyOutput,
      });
  const policyChange =
    !saveResult &&
    (validationChange || isPolicyChangeTool(policyToolName)) &&
    !errorText &&
    isOpenAppaPolicyChange(policyOutput, validationChange, part.input);
  // A proposal of a file this conversation previewed: the person approving
  // it reads that preview's diff, not the raw file a second time.
  const previewed = usePreviewedChange(part.toolCallId);
  const previewedChange =
    previewed && !saveResult && !policyChange && !errorText ? previewed : null;
  const input = withoutProxyTransportArguments({
    toolName: displayToolName,
    shortName: displayShortName,
    input:
      toolShortName === TOOL_GET_REMEDY_PLANS_SHORT_NAME
        ? withParsedArguments(part.input)
        : isApprovalRequested
          ? approvalDisplay.input
          : part.input,
  });
  // Whose credential the gateway used against the upstream server.
  const executedAs = extractMcpExecutedAs(
    toolResultPart ? toolResultPart.output : part.output,
  );

  const logsButton = errorText ? (
    <ToolErrorLogsButton toolName={displayToolName} />
  ) : null;
  const humanRuling = getHumanRulingDisplay({ part, toolResultPart });
  const settledHeaderState =
    task?.status === "cancelled"
      ? ("output-cancelled" as const)
      : humanRuling?.ruling === "deny"
        ? ("output-denied" as const)
        : getToolHeaderState({
            state: part.state || "input-available",
            toolResultPart,
            errorText,
            output: toolResultPart?.output ?? part.output,
            // A call a background task still runs outlives its turn.
            turnActive: turnActive || task?.status === "working",
          });
  // Waiting for a free place on its server: the call has not started.
  const headerState =
    isQueued && settledHeaderState === "input-available"
      ? ("input-queued" as const)
      : settledHeaderState;

  return (
    <Tool open className="mb-0" data-remedy-tool-call-id={part.toolCallId}>
      <ToolHeader
        type={`tool-${displayToolName}`}
        title={getToolCardTitle(displayToolName)}
        state={headerState}
        statusLabel={humanRuling?.label}
        isCollapsible={false}
        actionButton={logsButton}
        subtitle={
          remedyTarget ? (
            <RemedyTargetSubtitle target={remedyTarget} />
          ) : undefined
        }
        identityBadge={
          executedAs ? (
            <span className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
              Called as
              <ExecutedAsBadge
                executedAs={executedAs}
                meUserId={session?.user?.id}
              />
            </span>
          ) : undefined
        }
      />
      <ToolContent>
        {remedyTarget ? (
          <RemedyBlockedCallSection
            target={remedyTarget}
            toolIconMap={toolIconMap}
            onShowBlockedCall={onShowBlockedCall}
          />
        ) : null}
        {task ? (
          <McpTaskStatusRow
            task={task}
            onCancel={cancelTask}
            isCancelling={isCancellingTask}
          />
        ) : null}
        {hasToolRequest(input) ? <ToolInput input={input} defaultOpen /> : null}
        {previewedChange ? (
          <PreviewedChangeReview previewed={previewedChange} input={input} />
        ) : null}
        {nestedToolCalls}
        {isApprovalRequested &&
          onToolApprovalResponse &&
          "approval" in part &&
          part.approval?.id && (
            <ToolStatusRow
              icon={
                <ClockIcon className="mt-0.5 size-4 flex-none text-amber-600" />
              }
              title="Approval required"
              description={
                previewedChange
                  ? proposalApprovalText(previewedChange)
                  : "Review this tool call before it can continue."
              }
              actions={[
                {
                  label: "Approve",
                  variant: "secondary",
                  icon: <CheckCircleIcon className="size-4" />,
                  onClick: () =>
                    onToolApprovalResponse({
                      id: (part as { approval: { id: string } }).approval.id,
                      approved: true,
                    }),
                },
                {
                  label: "Decline",
                  variant: "outline",
                  onClick: () =>
                    onToolApprovalResponse({
                      id: (part as { approval: { id: string } }).approval.id,
                      approved: false,
                      reason: "User denied",
                    }),
                },
              ]}
            />
          )}
        {/* A policy change's result reads as its diff, a save's as one line. */}
        {policyChange || saveResult ? (
          <div className="px-3 pt-2">
            <SectionLabel accent="bg-emerald-400">Result</SectionLabel>
          </div>
        ) : null}
        {policyChange && (
          <OpenAppaPolicyChange
            output={policyOutput}
            validationChange={validationChange}
            input={part.input}
          />
        )}
        {saveResult === "validation" ? (
          <OpenAppaValidationCompletion output={policyOutput} />
        ) : saveResult === "policy" ? (
          <OpenAppaPolicyCompletion output={policyOutput} />
        ) : null}
        {/* One section for the outcome. A failed call shows its error here
            once, with or without a result beside it. */}
        {!policyChange &&
          !saveResult &&
          (toolResultPart || Boolean(part.output) || errorText) && (
            <ToolOutput
              label={errorText ? "Error" : "Result"}
              output={toolResultPart ? toolResultPart.output : part.output}
              errorText={errorText}
              // A Guardrails tool answers in prose: wrap it to the card.
              wrapLongLines={isRequiredOpenAppaToolShortName(
                toolShortName ?? "",
              )}
            />
          )}
      </ToolContent>
    </Tool>
  );
}
