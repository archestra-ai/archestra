import { useEffect, useRef, useState } from "react";

/**
 * How many of `total` items to show, growing one at a time and at most once
 * per `holdMs`, so that each item stays long enough to be read however fast
 * new ones come. When items come faster than that, the older unseen ones are
 * skipped: at most `maxBehind` wait behind the one shown. The first items to
 * come show at once. With reduced motion asked for, everything
 * shows at once.
 */
export function useRevealCount(
  total: number,
  {
    holdMs = 3_500,
    maxBehind = 2,
  }: { holdMs?: number; maxBehind?: number } = {},
): number {
  const [shown, setShown] = useState(total);
  const lastShownAt = useRef(0);
  const instant = prefersReducedMotion();
  // A list that shrank (the data was deleted) shows what is left.
  if (shown > total) setShown(total);
  useEffect(() => {
    if (instant || shown >= total) return;
    // The time left of the item shown now; the first one shows at once.
    const wait =
      shown === 0
        ? 0
        : Math.max(0, holdMs - (Date.now() - lastShownAt.current));
    const timer = setTimeout(() => {
      lastShownAt.current = Date.now();
      // The first items to come (the page opened, or the run began) show at
      // once, the newest on top; after that one at a time.
      setShown((n) => (n === 0 ? total : Math.max(n + 1, total - maxBehind)));
    }, wait);
    return () => clearTimeout(timer);
  }, [instant, shown, total, holdMs, maxBehind]);
  return instant ? total : Math.min(shown, total);
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}
