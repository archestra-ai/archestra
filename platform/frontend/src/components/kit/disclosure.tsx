"use client";

import * as CollapsiblePrimitive from "@radix-ui/react-collapsible";
import { ChevronDown } from "lucide-react";
import type * as React from "react";

import { Button } from "@/components/kit/button";
import { cn } from "@/lib/utils/tailwind";

/**
 * A row that opens more under it: a full-width ghost button with a chevron
 * that turns when open, then the content under a rule. For help or details
 * most people skip ("How to connect"), at the foot of a card.
 */
export function Disclosure({
  title,
  open,
  onOpenChange,
  children,
  className,
}: {
  title: React.ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <CollapsiblePrimitive.Root
      open={open}
      onOpenChange={onOpenChange}
      className={cn("group/disclosure", className)}
    >
      <CollapsiblePrimitive.Trigger asChild>
        <Button
          type="button"
          variant="ghost"
          className="h-12 w-full justify-start gap-2 rounded-none px-4 font-medium focus-visible:ring-inset"
        >
          <ChevronDown
            aria-hidden
            className="-rotate-90 text-muted-foreground transition-transform group-data-[state=open]/disclosure:rotate-0 motion-reduce:transition-none"
          />
          {title}
        </Button>
      </CollapsiblePrimitive.Trigger>
      <CollapsiblePrimitive.Content className="border-t p-4">
        {children}
      </CollapsiblePrimitive.Content>
    </CollapsiblePrimitive.Root>
  );
}

/**
 * A card whose header folds it to one line: a group of rows (a pool's
 * order) that people collapse to see the whole. The header is the card's
 * top row: a chevron and the title as one button, `summary` after the title
 * while folded (a count, a few logos), and `actions` on the right, which
 * stay outside the button. Open, the content sits under a rule.
 *
 * Controlled or not; a "Collapse all" above several cards controls them.
 */
export function DisclosureCard({
  title,
  summary,
  actions,
  open,
  defaultOpen = true,
  onOpenChange,
  highlighted = false,
  children,
  className,
}: {
  title: React.ReactNode;
  /** Shown after the title while folded. */
  summary?: React.ReactNode;
  /** Buttons on the right of the header. */
  actions?: React.ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Rings the card, as a drop target while something is dragged over it. */
  highlighted?: boolean;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <CollapsiblePrimitive.Root
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
      data-highlighted={highlighted || undefined}
      className={cn(
        "group/disclosure overflow-hidden rounded-lg border bg-card text-sm transition-shadow data-[highlighted]:border-ring data-[highlighted]:ring-[3px] data-[highlighted]:ring-ring/20",
        className,
      )}
    >
      <div className="flex min-h-12 items-center gap-2 pr-4">
        <CollapsiblePrimitive.Trigger asChild>
          <Button
            type="button"
            variant="ghost"
            className="h-12 min-w-0 flex-1 justify-start gap-2 rounded-none px-4 font-medium text-strong hover:bg-transparent focus-visible:ring-inset"
          >
            <ChevronDown
              aria-hidden
              className="-rotate-90 text-muted-foreground transition-transform group-data-[state=open]/disclosure:rotate-0 motion-reduce:transition-none"
            />
            <span className="truncate">{title}</span>
            {summary && (
              <span className="flex min-w-0 items-center gap-2 font-normal text-muted-foreground group-data-[state=open]/disclosure:hidden">
                {summary}
              </span>
            )}
          </Button>
        </CollapsiblePrimitive.Trigger>
        {actions && (
          <div className="flex shrink-0 items-center gap-2">{actions}</div>
        )}
      </div>
      <CollapsiblePrimitive.Content className="border-t">
        {children}
      </CollapsiblePrimitive.Content>
    </CollapsiblePrimitive.Root>
  );
}
