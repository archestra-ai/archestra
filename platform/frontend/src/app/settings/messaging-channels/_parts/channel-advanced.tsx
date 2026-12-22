"use client";

import { ChevronDown } from "lucide-react";
import type * as React from "react";
import { useState } from "react";
import { DisclosureCard } from "@/components/kit/disclosure";
import { Card } from "@/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { cn } from "@/lib/utils/tailwind";
import { useChannelVariant } from "./channel-variant.context";

/**
 * A provider's rare settings, out of the way until someone needs them. A
 * panel like a setup step, closed until its header is clicked. Holds
 * {@link ChannelSettingRow}s.
 */
export function ChannelAdvanced({
  summary,
  children,
}: {
  /** What is inside, shown under the title. */
  summary: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  if (useChannelVariant() === "kit") {
    return (
      <DisclosureCard
        title="Advanced"
        summary={summary}
        open={open}
        onOpenChange={setOpen}
      >
        <div className="flex flex-col gap-6 p-4">{children}</div>
      </DisclosureCard>
    );
  }

  return (
    <Collapsible open={open} onOpenChange={setOpen} asChild>
      {/* It has no heading of its own, so it sits as close to the panels above
          as they sit to each other, not a section apart. */}
      <Card className="-mt-4 gap-0 py-0">
        <CollapsibleTrigger asChild>
          <UnstyledButton className="flex w-full items-center justify-between gap-4 rounded-xl px-4 py-3 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
            <span className="flex flex-col gap-1">
              <span className="text-sm font-medium">Advanced</span>
              <span className="text-xs text-muted-foreground">{summary}</span>
            </span>
            <ChevronDown
              className={cn(
                "size-4 shrink-0 text-muted-foreground transition-transform",
                open && "rotate-180",
              )}
            />
          </UnstyledButton>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="mx-4 flex flex-col gap-6 border-t py-4">
            {children}
          </div>
        </CollapsibleContent>
      </Card>
    </Collapsible>
  );
}

/** One setting under {@link ChannelAdvanced}: what it is, and its control. */
export function ChannelSettingRow({
  title,
  description,
  action,
  children,
}: {
  title: string;
  description?: React.ReactNode;
  /** A button on the right. */
  action?: React.ReactNode;
  /** A larger control below the title, e.g. a row of mode tiles. */
  children?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <p className="text-sm font-medium">{title}</p>
          {description && (
            <p className="text-xs text-muted-foreground">{description}</p>
          )}
        </div>
        {action}
      </div>
      {children}
    </div>
  );
}
