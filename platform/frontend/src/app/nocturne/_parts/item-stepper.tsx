"use client";

import { ChevronLeft, ChevronRight, type LucideIcon } from "lucide-react";
import { useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useRouter, useSearchParams } from "@/lib/navigation";

/**
 * Previous and next buttons for a rated item's page, over the list it was
 * opened from (`ids`, in the list's order). Shift+← and Shift+→ do the same,
 * except while typing in a field. Keeps the page's query, so the list stays
 * the same from item to item.
 */
export function ItemStepper({
  ids,
  currentId,
  basePath,
}: {
  ids: string[];
  currentId: string;
  /** The page of one item, without the id: `/nocturne/proposals`. */
  basePath: string;
}) {
  const router = useRouter();
  const query = useSearchParams().toString();
  const index = ids.indexOf(currentId);
  const hrefOf = (id: string | undefined) =>
    id && `${basePath}/${id}${query ? `?${query}` : ""}`;
  const previousHref = index > 0 ? hrefOf(ids[index - 1]) : undefined;
  const nextHref = index >= 0 ? hrefOf(ids[index + 1]) : undefined;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) {
        return;
      }
      if (isTyping(event.target)) return;
      const href =
        event.key === "ArrowLeft"
          ? previousHref
          : event.key === "ArrowRight"
            ? nextHref
            : undefined;
      if (!href) return;
      event.preventDefault();
      router.push(href);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previousHref, nextHref, router]);

  if (index < 0) return null;

  return (
    <div className="flex items-center gap-2">
      <span className="mr-1 text-sm text-muted-foreground tabular-nums">
        {index + 1} of {ids.length}
      </span>
      <StepButton
        label="Previous"
        shortcut="←"
        icon={ChevronLeft}
        href={previousHref}
      />
      <StepButton
        label="Next"
        shortcut="→"
        icon={ChevronRight}
        href={nextHref}
      />
    </div>
  );
}

// === internal ===

/** A step to another item; its keys show on hover. */
function StepButton({
  label,
  shortcut,
  icon: Icon,
  href,
}: {
  label: string;
  shortcut: string;
  icon: LucideIcon;
  /** Undefined at the end of the list. */
  href: string | undefined;
}) {
  const router = useRouter();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="outline"
          size="icon-sm"
          disabled={!href}
          onClick={() => href && router.push(href)}
          aria-label={label}
        >
          <Icon className="size-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent className="flex items-center gap-1">
        <span>{label}</span>
        <Kbd>⇧</Kbd>
        <Kbd>{shortcut}</Kbd>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Shift+arrow selects text in a field; leave it to the field. An empty text
 * area has nothing to select: rating an item puts the cursor in one, and the
 * keys still step on from there.
 */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLTextAreaElement) return target.value !== "";
  return target.isContentEditable || target.matches("input, select");
}
