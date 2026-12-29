"use client";

import * as React from "react";
import { Tooltip } from "@/components/kit/tooltip";
import { cn } from "@/lib/utils/tailwind";

/**
 * One line of text, cut off with "…" when it doesn't fit. Only when it is
 * cut off, hovering it shows the whole text in a tooltip, so nothing is
 * lost to the ellipsis. Text that fits gets no tooltip.
 */
function Truncate({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  // A callback ref: adding the tooltip re-creates the span, and the new one
  // is the one to watch.
  const [node, setNode] = React.useState<HTMLSpanElement | null>(null);
  const [cut, setCut] = React.useState(false);
  React.useEffect(() => {
    if (!node) return;
    const measure = () => {
      if (node.isConnected) setCut(node.scrollWidth > node.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return (
    <Tooltip content={cut ? children : null}>
      <span ref={setNode} className={cn("block min-w-0 truncate", className)}>
        {children}
      </span>
    </Tooltip>
  );
}

export { Truncate };
