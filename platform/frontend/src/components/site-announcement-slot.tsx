"use client";

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils/tailwind";

/**
 * Where the site announcement sits: the first thing in the page's own
 * column, above its title, so its edges line up with the title's.
 *
 * Page layouts (`PageBar`, `PageLayout`) render a `SiteAnnouncementSlot`
 * with their column's padding; the app shell portals the announcement into
 * the first one on the page. A page with neither layout gets it at the top
 * of its content (see `SiteAnnouncementHost`).
 */
export function SiteAnnouncementSlot({ className }: { className?: string }) {
  const register = useContext(SlotRegistryContext);
  const ref = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element || !register) return;
      return register(element);
    },
    [register],
  );
  if (!register) return null;
  return (
    <div
      ref={ref}
      data-site-announcement-slot
      // Without an announcement the slot takes no room at all.
      className={cn("empty:hidden", className)}
    />
  );
}

/**
 * Renders `children` (the announcements) into the page's slot, or, on a page
 * without one, at the top of the page with the `PageBar`'s 16px edges.
 */
export function SiteAnnouncementHost({
  announcements,
  children,
}: {
  announcements: ReactNode;
  children: ReactNode;
}) {
  const [slots, setSlots] = useState<HTMLElement[]>([]);
  const register = useCallback((element: HTMLElement) => {
    setSlots((current) => [...current, element]);
    return () =>
      setSlots((current) => current.filter((slot) => slot !== element));
  }, []);
  // The page's own slot comes first in the document; one in a dialog or a
  // nested layout comes after it.
  const target = useMemo(
    () =>
      [...slots].sort((a, b) =>
        a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING
          ? -1
          : 1,
      )[0] ?? null,
    [slots],
  );
  return (
    <SlotRegistryContext.Provider value={register}>
      {target ? (
        createPortal(announcements, target)
      ) : (
        <div className="shrink-0 px-4 pt-6 pb-4 empty:hidden">
          {announcements}
        </div>
      )}
      {children}
    </SlotRegistryContext.Provider>
  );
}

// ===

const SlotRegistryContext = createContext<
  ((element: HTMLElement) => () => void) | null
>(null);
