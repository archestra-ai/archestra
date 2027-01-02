"use client";

import * as CollapsiblePrimitive from "@radix-ui/react-collapsible";
import { ChevronDown, ChevronRight } from "lucide-react";
import type * as React from "react";

import { Button, PlainButton } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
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
 * One quiet line in running content that opens more under it: what an agent
 * did in a chat. A few words on the text's own edge, then a status in its own
 * colour, small marks and the chevron; a step has its mark first. No box of
 * its own, so many of them read as text. The whole row is pressed, so closing
 * it again needs no aiming when its marks have gone. The caller renders what
 * opens, because part of it can stay on screen while the line is closed.
 */
export function DisclosureLine({
  chips = [],
  icons,
  title,
  tone = "muted",
  detail,
  statuses = [],
  label,
  isStep = false,
  disabled = false,
  open,
  onOpenChange,
}: {
  /** Named things the line is about, after its icons. */
  chips?: { label: string; icon?: React.ReactNode }[];
  icons?: React.ReactNode;
  title: string;
  /** `strong` names a step, `warning` waits for the person. */
  tone?: LineTone;
  /** What the step was called with, in code type, cut to fit. */
  detail?: string;
  statuses?: { label: string; tone: LineTone; icon?: React.ReactNode }[];
  /** The name for screen readers, when the words alone say too much. */
  label?: string;
  /** One of the rows a line opens to: no chevron of its own. */
  isStep?: boolean;
  disabled?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const marks = icons && (
    <span aria-hidden className="flex shrink-0 items-center gap-2">
      {icons}
    </span>
  );
  return (
    <PlainButton
      data-kit
      data-slot={isStep ? "disclosure-step" : "disclosure-line"}
      aria-expanded={disabled ? undefined : open}
      aria-label={label}
      disabled={disabled}
      onClick={() => onOpenChange(!open)}
      className={cn(
        "flex min-h-8 max-w-full items-center gap-2 rounded-md text-left text-sm text-muted-foreground outline-none transition-colors enabled:hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 [@media(hover:none)]:min-h-11",
        !isStep && "w-full",
      )}
    >
      {isStep && marks}
      <span
        className={cn(
          LINE_TONES[tone],
          detail && "max-w-3/5 shrink-0",
          chips.length > 0 && "shrink-0",
        )}
      >
        {title}
      </span>
      {detail && (
        <span className="min-w-0 truncate font-mono text-xs">{detail}</span>
      )}
      {statuses.map((status) => (
        <span
          key={status.label}
          className={cn(
            "flex shrink-0 items-center gap-1",
            isStep && "text-xs",
            LINE_TONES[status.tone],
          )}
        >
          {status.icon}
          <span>{status.label}</span>
        </span>
      ))}
      {!isStep && marks}
      {chips.map((chip) => (
        <Chip
          key={chip.label}
          tone="muted"
          icon={chip.icon}
          className="shrink text-muted-foreground"
        >
          {chip.label}
        </Chip>
      ))}
      {!isStep && (
        <ChevronRight
          aria-hidden
          className={cn(
            "size-4 shrink-0 transition-transform motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
      )}
    </PlainButton>
  );
}

type LineTone = keyof typeof LINE_TONES;

const LINE_TONES = {
  muted: undefined,
  strong: "text-foreground",
  info: "text-info",
  success: "text-success",
  warning: "text-warning",
  destructive: "text-destructive",
};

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
