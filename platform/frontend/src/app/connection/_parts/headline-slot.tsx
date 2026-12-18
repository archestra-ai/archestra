import type { ReactNode } from "react";
import { cn } from "@/lib/utils/tailwind";

/** How the main card's headline is set. */
export const HEADLINE =
  "text-2xl font-semibold tracking-tight text-balance md:text-3xl";

/**
 * Where the main card's headline is. Whatever a state shows there takes the
 * room the headline takes at this width, one line or two, so the card keeps
 * its height and what is under the headline stays where it is.
 */
export function HeadlineSlot({
  headline,
  children,
}: {
  /** The headline whose room the slot keeps. */
  headline: string;
  children: ReactNode;
}) {
  return (
    <div className="grid min-h-9 grid-cols-[minmax(0,1fr)]">
      <p aria-hidden className={cn(HEADLINE, "invisible [grid-area:1/1]")}>
        {headline}
      </p>
      <div className="min-w-0 [grid-area:1/1]">{children}</div>
    </div>
  );
}
