"use client";

import {
  BookOpenIcon,
  BrainIcon,
  Loader2Icon,
  WebhookIcon,
} from "lucide-react";
import {
  type ComponentProps,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { ThinkingText } from "@/components/ai-elements/reasoning";
import { DisclosureLine } from "@/components/kit/disclosure";
import { getCompactToolState } from "@/lib/chat/chat-tools-display.utils";
import { useArchestraMcpIdentity } from "@/lib/mcp/archestra-mcp-server";
import {
  CompactToolGroup,
  getToolCallDisplay,
  ToolCallIcon,
} from "./compact-tool-call";
import { useMcpTaskLookup } from "./mcp-task-context";
import {
  summarizeWork,
  thinkingTitle,
  type WorkCallState,
} from "./work-line.utils";
import { getLoadedSkill } from "./work-step";

/**
 * One stretch of an agent's work as a single line: "Made 6 tool calls in 24
 * seconds". It opens to its steps in order: each stretch of thinking and each
 * call, with the call's card under it. Closed, it still shows what the person
 * has to see or act on (see `steps` on CompactToolGroup).
 */
export function WorkLine({
  tools,
  thoughts,
  isTrailing,
  isTurnObserved,
  isThinkingLive,
  onBeforeToggle,
  ...group
}: Omit<ComponentProps<typeof CompactToolGroup>, "steps" | "className"> & {
  thoughts: { partIndex: number; text: string }[];
  /** The turn was sent while this chat was open, so its time can be told. */
  isTurnObserved: boolean;
  /** Nothing renders below this work yet. */
  isTrailing: boolean;
  /** The model is thinking right now, as the latest part of this work. */
  isThinkingLive: boolean;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const { isToolName, getToolShortName } = useArchestraMcpIdentity();
  const getTask = useMcpTaskLookup();
  const { turnActive = false, toolIconMap, renderAuthCard } = group;

  const states: WorkCallState[] = [];
  const marks = new Map<string, ReactNode>();
  const skills: string[] = [];
  for (const entry of tools) {
    if (entry.kind === "hook") continue;
    const state = getCompactToolState({
      part: entry.part,
      toolResultPart: entry.toolResultPart,
      turnActive,
    });
    const display = getToolCallDisplay({
      entry,
      state,
      toolIconMap,
      isToolName,
      getToolShortName,
    });
    const taskStatus = getTask(entry.part.toolCallId)?.status;
    // A background task outlives its turn: it runs on until it reports back,
    // and a cancelled one still delivers a result.
    if (taskStatus === "cancelled") states.push("cancelled");
    else if (taskStatus === "working" && state === "cancelled")
      states.push("running");
    else if (display.isBlocked) states.push("blocked");
    // Its card under the line already says what it needs.
    else if (state === "error" && renderAuthCard?.(entry))
      states.push("completed");
    else states.push(state);

    // A skill that did not load is a failed call like any other.
    const skill =
      state === "completed" || state === "running"
        ? getLoadedSkill(entry, getToolShortName)
        : null;
    if (skill?.name) {
      skills.push(skill.name);
    } else {
      const key = display.isGuardrailsTool
        ? "guardrails"
        : (display.catalogId ?? display.icon ?? "unknown");
      if (!marks.has(key)) {
        marks.set(
          key,
          <ToolCallIcon
            icon={display.icon}
            catalogId={display.catalogId}
            isGuardrailsTool={display.isGuardrailsTool}
          />,
        );
      }
    }
  }

  const isWaiting = states.includes("approval-requested");
  const isLive =
    !isWaiting && ((turnActive && isTrailing) || states.includes("running"));
  const seconds = useObservedSeconds({
    isRunning: isLive,
    canTell: isTurnObserved && !states.some((state) => state !== "running"),
  });
  const thoughtSeconds = useThoughtSeconds(
    isThinkingLive && isTurnObserved ? thoughts.at(-1)?.partIndex : undefined,
  );

  const isThinkingOnly = tools.length === 0;
  const summary = summarizeWork({
    calls: states,
    skillCount: skills.length,
    hookCount: tools.length - states.length,
    hasThinking: thoughts.length > 0,
    isLive,
    endedEarly: isTrailing && !turnActive,
    seconds: isThinkingOnly
      ? thoughtSeconds.get(thoughts[0]?.partIndex ?? -1)
      : seconds,
  });

  if (marks.size === 0 && skills.length === 0) {
    marks.set(
      "other",
      thoughts.length > 0 ? (
        <BrainIcon className="size-4" />
      ) : (
        <WebhookIcon className="size-4" />
      ),
    );
  }

  const setOpen = (open: boolean) => {
    onBeforeToggle?.();
    setIsOpen(open);
  };

  return (
    <div className="mb-4">
      <DisclosureLine
        chips={skillChips(skills)}
        icons={
          (isLive || marks.size > 0) && (
            <>
              {isLive && (
                <Loader2Icon className="size-4 animate-spin text-info motion-reduce:animate-none" />
              )}
              {[...marks].slice(0, MAX_MARKS).map(([key, mark]) => (
                <span
                  key={key}
                  className="flex size-4 items-center justify-center"
                >
                  {mark}
                </span>
              ))}
            </>
          )
        }
        {...summary}
        open={isOpen}
        onOpenChange={setOpen}
      />
      {isOpen && isThinkingOnly && (
        <ThoughtText>
          {thoughts.map(({ text }) => text).join("\n\n")}
        </ThoughtText>
      )}
      {tools.length > 0 && (
        <CompactToolGroup
          {...group}
          tools={tools}
          onBeforeToggle={onBeforeToggle}
          steps={{
            isOpen,
            thoughts: thoughts.map(({ partIndex, text }, index) => ({
              partIndex,
              node: (
                <ThoughtStep
                  key={`thought-${partIndex}`}
                  text={text}
                  isLive={isThinkingLive && index === thoughts.length - 1}
                  seconds={thoughtSeconds.get(partIndex)}
                  onBeforeToggle={onBeforeToggle}
                />
              ),
            })),
          }}
          className={isOpen ? "mb-0 pl-6" : "mb-0"}
        />
      )}
    </div>
  );
}

// === Internal helpers ===

function ThoughtStep({
  text,
  isLive,
  seconds,
  onBeforeToggle,
}: {
  text: string;
  isLive: boolean;
  seconds: number | undefined;
  onBeforeToggle?: () => void;
}) {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <div className="flex flex-col">
      <DisclosureLine
        isStep
        icons={<BrainIcon className="size-4" />}
        title={thinkingTitle({ isLive, seconds })}
        open={isOpen}
        onOpenChange={(open) => {
          onBeforeToggle?.();
          setIsOpen(open);
        }}
      />
      {isOpen && <ThoughtText>{text}</ThoughtText>}
    </div>
  );
}

function ThoughtText({ children }: { children: string }) {
  return (
    <div className="pt-1 pb-3 pl-6 text-sm text-muted-foreground">
      <ThinkingText>{children}</ThinkingText>
    </div>
  );
}

/** The skills by name; past two, how many more. */
function skillChips(names: readonly string[]) {
  const unique = [...new Set(names)];
  const shown = unique.length > 2 ? unique.slice(0, 1) : unique;
  return [
    ...shown.map((label) => ({ label, icon: <BookOpenIcon aria-hidden /> })),
    ...(unique.length > shown.length
      ? [{ label: `${unique.length - shown.length} more skills` }]
      : []),
  ];
}

/** More marks than this stop telling servers apart and push the words away. */
const MAX_MARKS = 4;

/**
 * How long the work ran, from watching it run. Pauses (an approval the
 * person has not answered) don't count. Undefined unless it was watched from
 * its start: messages carry no timings, and a partial time would read as the
 * whole.
 */
function useObservedSeconds({
  isRunning,
  canTell,
}: {
  isRunning: boolean;
  /** Read once, as the line first shows. */
  canTell: boolean;
}): number | undefined {
  const [sawStart] = useState(canTell);
  const elapsedMs = useRef(0);
  const [seconds, setSeconds] = useState<number>();

  useEffect(() => {
    if (!isRunning) return;
    const startedAt = Date.now();
    return () => {
      elapsedMs.current += Date.now() - startedAt;
      setSeconds(toSeconds(elapsedMs.current));
    };
  }, [isRunning]);

  return sawStart ? seconds : undefined;
}

/** How long each thought took, by its part, for those that streamed in here. */
function useThoughtSeconds(
  livePartIndex: number | undefined,
): ReadonlyMap<number, number> {
  const [seconds, setSeconds] = useState<ReadonlyMap<number, number>>(
    () => new Map(),
  );

  useEffect(() => {
    if (livePartIndex === undefined) return;
    const startedAt = Date.now();
    return () => {
      const took = toSeconds(Date.now() - startedAt);
      setSeconds((previous) => new Map(previous).set(livePartIndex, took));
    };
  }, [livePartIndex]);

  return seconds;
}

function toSeconds(ms: number): number {
  return Math.max(1, Math.round(ms / 1000));
}
