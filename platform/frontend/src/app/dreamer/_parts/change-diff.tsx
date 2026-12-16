"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { DreamerCard } from "./dreamer-ui";
import type { DreamerProposal } from "./dreamer.query";
import { proposalDiff } from "./dreamer.utils";

/** A change longer than this many lines shows only its start until opened. */
const COLLAPSED_LINES = 10;

/**
 * The proposal's change: the file it goes to, then its lines as a diff. Long
 * lines wrap; a change of more than ten lines shows its first ten and a
 * button for the rest.
 */
export function ChangeDiff({ proposal }: { proposal: DreamerProposal }) {
  const { path, lines } = proposalDiff(proposal);
  const [expanded, setExpanded] = useState(false);
  const long = lines.length > COLLAPSED_LINES;
  const shown = long && !expanded ? lines.slice(0, COLLAPSED_LINES) : lines;
  return (
    <DreamerCard className="overflow-hidden">
      <div className="border-b px-4 py-2 font-mono text-xs">{path}</div>
      <pre className="whitespace-pre-wrap break-words py-2 font-mono text-xs leading-5">
        {shown.map((line, index) => (
          <div
            // oxlint-disable-next-line react/no-array-index-key -- diff lines are positional and never reorder
            key={index}
            className={
              line.kind === "add"
                ? "flex bg-green-50 px-4 text-green-900 dark:bg-green-950/40 dark:text-green-200"
                : "flex bg-red-50 px-4 text-red-900 dark:bg-red-950/40 dark:text-red-200"
            }
          >
            <span aria-hidden className="shrink-0 select-none pr-2">
              {line.kind === "add" ? "+" : "-"}
            </span>
            <span className="min-w-0 flex-1">{line.text}</span>
          </div>
        ))}
      </pre>
      {long && (
        <div className="border-t px-4 py-1">
          <Button
            variant="link"
            size="sm"
            className="h-auto px-0 text-xs"
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? "Show less" : `Show all ${lines.length} lines`}
          </Button>
        </div>
      )}
    </DreamerCard>
  );
}
