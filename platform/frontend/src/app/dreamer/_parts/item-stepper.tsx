"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect } from "react";
import { Button } from "@/components/ui/button";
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
  const previousId = index > 0 ? ids[index - 1] : undefined;
  const nextId = index >= 0 ? ids[index + 1] : undefined;

  useEffect(() => {
    const hrefOf = (id: string) =>
      `${basePath}/${id}${query ? `?${query}` : ""}`;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) {
        return;
      }
      if (isTyping(event.target)) return;
      const id =
        event.key === "ArrowLeft"
          ? previousId
          : event.key === "ArrowRight"
            ? nextId
            : undefined;
      if (!id) return;
      event.preventDefault();
      router.push(hrefOf(id));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [basePath, query, previousId, nextId, router]);

  if (index < 0 || ids.length < 2) return null;
  const hrefOf = (id: string) => `${basePath}/${id}${query ? `?${query}` : ""}`;

  return (
    <div className="flex items-center gap-1">
      <Button
        variant="outline"
        size="icon-sm"
        disabled={!previousId}
        onClick={() => previousId && router.push(hrefOf(previousId))}
        aria-label="Previous"
        title="Previous (Shift+←)"
      >
        <ChevronLeft />
      </Button>
      <span className="min-w-14 text-center text-xs text-muted-foreground tabular-nums">
        {index + 1} of {ids.length}
      </span>
      <Button
        variant="outline"
        size="icon-sm"
        disabled={!nextId}
        onClick={() => nextId && router.push(hrefOf(nextId))}
        aria-label="Next"
        title="Next (Shift+→)"
      >
        <ChevronRight />
      </Button>
    </div>
  );
}

/** The query a list adds to an item's link, so its page steps over that list. */
export function listQuery(params: {
  runId: string | undefined;
  owner: string | undefined;
}): string {
  const query = new URLSearchParams();
  if (params.runId) query.set("run", params.runId);
  if (params.owner) query.set("owner", params.owner);
  const text = query.toString();
  return text ? `?${text}` : "";
}

// === internal ===

/** Shift+arrow selects text in a field; leave it to the field. */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT"
  );
}
