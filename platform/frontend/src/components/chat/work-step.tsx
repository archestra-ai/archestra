"use client";

import {
  type ArchestraToolShortName,
  parseFullToolName,
  TOOL_LOAD_SKILL_SHORT_NAME,
  TOOL_RUN_TOOL_SHORT_NAME,
} from "@archestra/shared";
import {
  BanIcon,
  BookOpenIcon,
  CheckIcon,
  CircleAlertIcon,
  ClockIcon,
  Loader2Icon,
  SquareIcon,
  WebhookIcon,
  XIcon,
} from "lucide-react";
import { type ComponentProps, type ReactNode, useState } from "react";
import { DisclosureLine } from "@/components/kit/disclosure";
import {
  getCompactToolState,
  getHumanRulingDisplay,
  withParsedArguments,
} from "@/lib/chat/chat-tools-display.utils";
import { useArchestraMcpIdentity } from "@/lib/mcp/archestra-mcp-server";
import { getToolCardTitle } from "./chat-messages.utils";
import {
  type CompactEntry,
  getToolCallDisplay,
  ToolCallIcon,
} from "./compact-tool-call";
import type { HookRunChipData } from "./hook-run-chip";
import { useMcpTaskFor, useMcpTaskLookup } from "./mcp-task-context";
import { useElapsedSince } from "./mcp-task-status";
import { getBlockedAttempt } from "./openappa-blocked-attempt";
import { withoutProxyTransportArguments } from "./proxy-transport-arguments";
import { getSkillPillDisplay } from "./skill-pill";
import type { ToolIconMap } from "./tool-icon-map";
import { formatDuration } from "./work-line.utils";
import { toolStepDetail, toolStepTitle } from "./work-step.utils";

type ToolEntry = Exclude<CompactEntry, { kind: "hook" }>;
type StepStatus = NonNullable<
  ComponentProps<typeof DisclosureLine>["statuses"]
>[number] & {
  /** How the state reads in the step's accessible name. */
  spoken?: string;
};

type StepProps = {
  isExpanded: boolean;
  isExpandable: boolean;
  onClick: () => void;
};

/**
 * One call: the server's mark, what it did, what it was sent, and a status
 * when there is something to say. A call that simply worked has none.
 */
export function ToolStep({
  entry,
  turnActive,
  toolIconMap,
  isRepeat,
  isExpanded,
  isExpandable,
  onClick,
}: StepProps & {
  entry: ToolEntry;
  turnActive: boolean;
  toolIconMap?: ToolIconMap;
  /** Listed under its tool's name, so only what differs is shown. */
  isRepeat: boolean;
}) {
  const { isToolName, getToolShortName } = useArchestraMcpIdentity();
  const status = useCallStatus({ entry, turnActive });
  const display = getToolCallDisplay({
    entry,
    state: getCompactToolState({
      part: entry.part,
      toolResultPart: entry.toolResultPart,
      turnActive,
    }),
    toolIconMap,
    isToolName,
    getToolShortName,
  });
  const skill = getLoadedSkill(entry, getToolShortName);
  const detail = skill
    ? (skill.source ?? "")
    : toolStepDetail(getCallInput({ entry, getToolShortName }));
  const title = skill
    ? `Load skill ${skill.name ?? ""}`.trim()
    : toolStepTitle(display.toolName);
  const spokenName = skill
    ? title
    : (getToolCardTitle(display.toolName) ??
      parseFullToolName(display.toolName).toolName.replace(/_/g, " "));

  return (
    <DisclosureLine
      isStep
      icons={
        isRepeat ? undefined : (
          <span className="flex size-4 items-center justify-center">
            {skill ? (
              <BookOpenIcon className="size-4" />
            ) : (
              <ToolCallIcon {...display} />
            )}
          </span>
        )
      }
      title={isRepeat ? detail || title : title}
      tone={isRepeat ? "muted" : "strong"}
      detail={isRepeat ? undefined : detail}
      statuses={status ? [status] : []}
      label={`${spokenName}${status?.spoken ? ` (${status.spoken})` : ""}`}
      disabled={!isExpandable}
      open={isExpanded}
      onOpenChange={onClick}
    />
  );
}

/** Many calls to one tool in a row: "Get task, 16 times". */
export function RepeatedStep({
  entries,
  turnActive,
  toolIconMap,
  onBeforeToggle,
  children,
}: {
  entries: ToolEntry[];
  turnActive: boolean;
  toolIconMap?: ToolIconMap;
  onBeforeToggle?: () => void;
  children: ReactNode;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const { isToolName, getToolShortName } = useArchestraMcpIdentity();
  const getTask = useMcpTaskLookup();
  const states = entries.map((entry) => {
    const state = getCompactToolState({
      part: entry.part,
      toolResultPart: entry.toolResultPart,
      turnActive,
    });
    const task = getTask(entry.part.toolCallId)?.status;
    if (task === "cancelled") return "cancelled";
    return task === "working" && state === "cancelled" ? "running" : state;
  });
  const count = (state: string) => states.filter((s) => s === state).length;
  const display = getToolCallDisplay({
    entry: entries[0],
    state: "completed",
    toolIconMap,
    isToolName,
    getToolShortName,
  });

  const statuses: StepStatus[] = [];
  if (count("running") > 0) statuses.push(STATUS.running);
  for (const [state, word, tone] of [
    ["error", "failed", "destructive"],
    ["denied", "declined", "muted"],
    ["cancelled", "cancelled", "muted"],
  ] as const) {
    if (count(state) > 0)
      statuses.push({ label: `${count(state)} ${word}`, tone });
  }

  return (
    <div className="flex flex-col">
      <DisclosureLine
        isStep
        icons={
          <span className="flex size-4 items-center justify-center">
            <ToolCallIcon {...display} />
          </span>
        }
        title={`${toolStepTitle(display.toolName)}, ${entries.length} times`}
        tone="strong"
        statuses={statuses}
        open={isOpen}
        onOpenChange={(open) => {
          onBeforeToggle?.();
          setIsOpen(open);
        }}
      />
      {isOpen && <div className="flex flex-col pl-6">{children}</div>}
    </div>
  );
}

/** A hook that ran between the calls, in a chat with hook debugging on. */
export function HookStep({
  data,
  isExpanded,
  isExpandable,
  onClick,
}: StepProps & { data: HookRunChipData }) {
  return (
    <DisclosureLine
      isStep
      icons={<WebhookIcon className="size-4" />}
      title={data.hookEventName ?? "Hook"}
      tone="strong"
      detail={data.fileName}
      statuses={[
        ...(data.outcome === "blocked" ? [STATUS.blocked] : []),
        ...(data.outcome === "error" || data.outcome === "timeout"
          ? [STATUS.failed]
          : []),
      ]}
      disabled={!isExpandable}
      open={isExpanded}
      onOpenChange={onClick}
    />
  );
}

/** The skill a `load_skill` call starts; null for any other call. */
export function getLoadedSkill(
  entry: ToolEntry,
  getToolShortName: (toolName: string) => ArchestraToolShortName | null,
): ReturnType<typeof getSkillPillDisplay> | null {
  if (getToolShortName(entry.toolName) !== TOOL_LOAD_SKILL_SHORT_NAME) {
    return null;
  }
  // With a `path` the call reads a file of a skill that is already loaded.
  const { name, path } = (entry.part.input ?? {}) as {
    name?: unknown;
    path?: unknown;
  };
  if (path) return null;
  return getSkillPillDisplay(typeof name === "string" && name ? name : null);
}

// === Internal helpers ===

const ICON = "size-3.5";

const STATUS = {
  approved: {
    label: "Approved by you",
    tone: "success",
    icon: <CheckIcon className={ICON} />,
  },
  failed: {
    label: "Failed",
    tone: "destructive",
    icon: <XIcon className={ICON} />,
    spoken: "error",
  },
  blocked: {
    label: "Blocked",
    tone: "warning",
    icon: <BanIcon className={ICON} />,
    spoken: "blocked",
  },
  running: {
    label: "Running",
    tone: "info",
    icon: (
      <Loader2Icon
        className={`${ICON} animate-spin motion-reduce:animate-none`}
      />
    ),
    spoken: "running",
  },
  queued: {
    label: "Queued",
    tone: "muted",
    icon: <ClockIcon className={ICON} />,
    spoken: "queued",
  },
  needsApproval: {
    label: "Needs approval",
    tone: "warning",
    icon: <CircleAlertIcon className={ICON} />,
    spoken: "approval required",
  },
  declined: {
    label: "Declined by you",
    tone: "muted",
    icon: <BanIcon className={ICON} />,
    spoken: "denied",
  },
  cancelled: {
    label: "Cancelled",
    tone: "muted",
    icon: <SquareIcon className={ICON} />,
    spoken: "cancelled",
  },
} satisfies Record<string, StepStatus>;

function useCallStatus({
  entry,
  turnActive,
}: {
  entry: ToolEntry;
  turnActive: boolean;
}): StepStatus | null {
  const { getToolShortName } = useArchestraMcpIdentity();
  const { task, isQueued } = useMcpTaskFor(entry.part.toolCallId);
  const state = getCompactToolState({
    part: entry.part,
    toolResultPart: entry.toolResultPart,
    turnActive,
  });
  // A server runs a few calls at a time. A waiting call can become a
  // background task before it starts; it still waits.
  const isWaiting = isQueued && state === "running";
  // A call a background task still runs outlives its turn, so the turn's end
  // does not make it a stopped call.
  const isInBackground =
    !isWaiting &&
    task?.status === "working" &&
    (state === "running" || state === "cancelled");
  const elapsed = useElapsedSince(task?.startedAt ?? 0, isInBackground);

  // A cancelled task still reports a result, so the call would read as done.
  if (task?.status === "cancelled") return STATUS.cancelled;
  if (isInBackground)
    return {
      ...STATUS.running,
      label: `Running for ${formatDuration(Math.floor(elapsed / 1000))}`,
      spoken: "running in the background",
    };
  if (isWaiting) return STATUS.queued;

  const ruling = getHumanRulingDisplay({
    part: entry.part,
    toolResultPart: entry.toolResultPart,
  });
  if (ruling) {
    const look =
      ruling.ruling === "approve"
        ? STATUS.approved
        : ruling.ruling === "deny"
          ? STATUS.declined
          : STATUS.queued;
    return { ...look, label: ruling.label, spoken: ruling.label.toLowerCase() };
  }
  const isBlocked =
    state === "completed" &&
    getBlockedAttempt({
      part: entry.part,
      toolName: entry.toolName,
      getToolShortName,
    }) !== null;
  if (isBlocked) return STATUS.blocked;
  switch (state) {
    case "running":
      return STATUS.running;
    case "approval-requested":
      return STATUS.needsApproval;
    case "error":
      return STATUS.failed;
    case "denied":
      return STATUS.declined;
    case "cancelled":
      return STATUS.cancelled;
    case "completed":
      return null;
  }
}

/** What the call sent its tool, out of any envelope around it. */
function getCallInput({
  entry,
  getToolShortName,
}: {
  entry: ToolEntry;
  getToolShortName: (toolName: string) => ArchestraToolShortName | null;
}): unknown {
  const { part, toolName } = entry;
  if (getBlockedAttempt({ part, toolName, getToolShortName })) {
    return (withParsedArguments(part.input) as { arguments?: unknown })
      .arguments;
  }
  const shortName = getToolShortName(toolName);
  const input = part.input as
    | { tool_name?: unknown; tool_args?: unknown }
    | undefined;
  return shortName === TOOL_RUN_TOOL_SHORT_NAME && input?.tool_name
    ? input.tool_args
    : withoutProxyTransportArguments({
        toolName,
        shortName,
        input: part.input,
      });
}
