"use client";

import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import Link from "@/components/link";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils/tailwind";

const MAX_VISIBLE_ITEMS = 2;

export type LinkedItem = {
  /** React key, stable across renders. */
  id: string;
  label: string;
  /** The object's own page. Without one the item is plain text. */
  href?: string;
  /** Leading glyph, so the kind of object reads before the text does. */
  icon?: LucideIcon;
  /** Detail shown on hover, such as when a schedule runs. */
  hint?: ReactNode;
  /** Render the label as code, for identifiers. */
  mono?: boolean;
};

/**
 * A list of objects in one table cell, on one line: the first two as links to
 * their pages, the rest behind a "+N more" button whose popover lists them as
 * links too. Callers render their own empty state.
 */
export function LinkedItemList({
  items,
  maxVisible = MAX_VISIBLE_ITEMS,
}: {
  items: LinkedItem[];
  maxVisible?: number;
}) {
  const visible = items.slice(0, maxVisible);
  const hidden = items.slice(maxVisible);

  return (
    <div className="flex min-w-0 items-center gap-x-3">
      {visible.map((item) => (
        <LinkedItemEntry key={item.id} item={item} />
      ))}
      {hidden.length > 0 && (
        <Popover>
          <PopoverTrigger asChild>
            <Button
              variant="link"
              size="xs"
              className="h-auto shrink-0 px-0 text-muted-foreground"
            >
              +{hidden.length} more
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-auto max-w-80 p-2">
            <ul className="max-h-64 space-y-1 overflow-y-auto">
              {hidden.map((item) => (
                <li key={item.id} className="flex">
                  <LinkedItemEntry item={item} />
                </li>
              ))}
            </ul>
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}

function LinkedItemEntry({ item }: { item: LinkedItem }) {
  const Icon = item.icon;
  const content = (
    <>
      {Icon && <Icon className="size-3.5 shrink-0 text-muted-foreground" />}
      {item.mono ? (
        <code className="truncate text-xs">{item.label}</code>
      ) : (
        <span className="truncate">{item.label}</span>
      )}
    </>
  );
  const className = "inline-flex min-w-0 items-center gap-1 text-sm";
  const entry = item.href ? (
    <Link
      href={item.href}
      className={cn(className, "cursor-pointer hover:underline")}
    >
      {content}
    </Link>
  ) : (
    <span className={className}>{content}</span>
  );
  if (!item.hint) return entry;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{entry}</TooltipTrigger>
      <TooltipContent>{item.hint}</TooltipContent>
    </Tooltip>
  );
}
