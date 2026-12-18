"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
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
  /** The page of one item, without the id: `/dreamer/proposals`. */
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
    <div className="flex flex-col items-end gap-1.5">
      <div className="flex items-center gap-2">
        <Button
          variant="outline"
          size="icon-lg"
          disabled={!previousHref}
          onClick={() => previousHref && router.push(previousHref)}
          aria-label="Previous"
          title="Previous (Shift+←)"
        >
          <ChevronLeft className="size-5" />
        </Button>
        <span className="min-w-16 text-center text-sm text-muted-foreground tabular-nums">
          {index + 1} of {ids.length}
        </span>
        <Button
          variant="outline"
          size="icon-lg"
          disabled={!nextHref}
          onClick={() => nextHref && router.push(nextHref)}
          aria-label="Next"
          title="Next (Shift+→)"
        >
          <ChevronRight className="size-5" />
        </Button>
      </div>
      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <Kbd>⇧</Kbd>
        <Kbd>←</Kbd>
        <span className="mr-2">previous</span>
        <Kbd>⇧</Kbd>
        <Kbd>→</Kbd>
        <span>next</span>
      </div>
    </div>
  );
}

// === internal ===

/** Shift+arrow selects text in a field; leave it to the field. */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.matches("input, textarea, select");
}
