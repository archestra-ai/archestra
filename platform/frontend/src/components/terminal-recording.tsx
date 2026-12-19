"use client";

import {
  ChevronLeft,
  ChevronRight,
  SkipBack,
  SkipForward,
  WrapText,
} from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { TerminalPlayback } from "@/components/terminal-playback";
import { indexTerminalRecording } from "@/components/terminal-recording-index";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { cn } from "@/lib/utils/tailwind";

/** A terminal recording is a sequence of screens, not just its final buffer. */
export function TerminalRecording({
  content,
  compact = false,
  actions,
}: {
  content: string;
  /**
   * For small screens: step buttons only, no jumps to the start or end, and
   * lines wrapped to start with.
   */
  compact?: boolean;
  /** At the end of the playback bar, such as a copy button. */
  actions?: ReactNode;
}) {
  const positions = useMemo(() => indexTerminalRecording(content), [content]);
  const [selectedOffset, setSelectedOffset] = useState<number | null>(null);
  // A phone is narrower than the recorded terminal: wrap rather than clip.
  const [wrapLines, setWrapLines] = useState(compact);
  const last = positions.length - 1;
  const matchingPosition =
    selectedOffset === null
      ? -1
      : positions.findIndex((offset) => offset >= selectedOffset);
  const position = matchingPosition === -1 ? last : matchingPosition;
  const replay =
    selectedOffset === null ? content : content.slice(0, positions[position]);
  const seek = (next: number) =>
    setSelectedOffset(next >= last ? null : positions[Math.max(0, next)]);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        className={cn(
          "flex shrink-0 items-center border-b border-slate-800 py-1 text-slate-400",
          compact ? "gap-1 px-1.5" : "gap-2 px-3",
        )}
      >
        {!compact && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Recording start"
            onClick={() => seek(0)}
            disabled={position === 0}
          >
            <SkipBack />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Previous recorded screen"
          onClick={() => seek(position - 1)}
          disabled={position === 0}
        >
          <ChevronLeft />
        </Button>
        <Slider
          aria-label="Recording position"
          min={0}
          max={Math.max(1, last)}
          step={1}
          value={[position]}
          onValueChange={([next]) => seek(next)}
          disabled={last === 0}
        />
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Next recorded screen"
          onClick={() => seek(position + 1)}
          disabled={position === last}
        >
          <ChevronRight />
        </Button>
        {!compact && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Recording end"
            onClick={() => seek(last)}
            disabled={position === last}
          >
            <SkipForward />
          </Button>
        )}
        <span className="min-w-10 text-right text-xs tabular-nums">
          {position === last
            ? "End"
            : `${Math.round((position / Math.max(1, last)) * 100)}%`}
        </span>
        <Button
          variant="ghost"
          size="sm"
          aria-label="Wrap lines"
          aria-pressed={wrapLines}
          title={
            wrapLines
              ? "Restore original layout"
              : "Wrap lines to the available width"
          }
          onClick={() => setWrapLines((value) => !value)}
          className="shrink-0 text-xs aria-pressed:bg-slate-800 aria-pressed:text-slate-200"
        >
          <WrapText />
          <span className="hidden sm:inline">Wrap lines</span>
        </Button>
        {actions}
      </div>
      <TerminalPlayback content={replay} wrapLines={wrapLines} />
    </div>
  );
}
