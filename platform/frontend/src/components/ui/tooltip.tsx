"use client";

import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import type * as React from "react";
import { useCallback } from "react";

import { cn } from "@/lib/utils/tailwind";

function TooltipProvider({
  delayDuration = 0,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      {...props}
    />
  );
}

function Tooltip({
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  return (
    <TooltipProvider>
      <TooltipPrimitive.Root data-slot="tooltip" {...props} />
    </TooltipProvider>
  );
}

function TooltipTrigger({
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />;
}

function TooltipContent({
  className,
  sideOffset = 6,
  children,
  noArrow = true,
  ref,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content> & {
  noArrow?: boolean;
}) {
  const contentRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (node) shrinkToWrappedText(node);
      if (typeof ref === "function") return ref(node);
      if (ref) ref.current = node;
    },
    [ref],
  );
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        ref={contentRef}
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        className={cn(
          "bg-popover text-popover-foreground border animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 w-fit origin-(--radix-tooltip-content-transform-origin) rounded-md px-3 py-1.5 text-xs text-balance shadow-md",
          className,
        )}
        {...props}
      >
        {children}
        {!noArrow && (
          <span className="[&>span]:z-[-50]">
            <TooltipPrimitive.Arrow className="bg-popover fill-popover border z-50 size-2.5 translate-y-[calc(-50%_-_2px)] rotate-45 rounded-[2px]" />
          </span>
        )}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  );
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };

// ===

/**
 * Wrapped text leaves its box as wide as the max width allows, and
 * `text-balance` only evens out the lines inside it, so a multi-line tooltip
 * shows a band of empty space on its right. CSS cannot shrink a box to its
 * widest wrapped line, so this measures the inline content (text, icons,
 * inline chips such as `kbd`) at any depth, including text inside `<p>` or
 * list items, and sets the width to the furthest right edge it reaches.
 * Content that already reaches the right edge (a right-aligned column, a
 * `justify-between` row) measures as wide as the box and is left alone, and
 * a width that would rewrap the content is undone.
 */
function shrinkToWrappedText(node: HTMLElement) {
  node.style.width = "";
  const range = document.createRange();
  // Test DOMs have no layout to measure.
  if (typeof range.getClientRects !== "function") return;
  const rects = inlineRects(node, range);
  if (rects.length < 2) return;
  const box = node.getBoundingClientRect();
  // The opening zoom scales the box, and its client rects with it.
  const scale = box.width / node.offsetWidth || 1;
  const style = getComputedStyle(node);
  const contentLeft =
    box.left +
    (Number.parseFloat(style.borderLeftWidth) +
      Number.parseFloat(style.paddingLeft)) *
      scale;
  const textWidth =
    (Math.max(...rects.map((rect) => rect.right)) - contentLeft) / scale;
  const width = Math.ceil(
    textWidth +
      Number.parseFloat(style.paddingLeft) +
      Number.parseFloat(style.paddingRight) +
      Number.parseFloat(style.borderLeftWidth) +
      Number.parseFloat(style.borderRightWidth),
  );
  if (width >= node.offsetWidth - 1) return;
  const height = node.offsetHeight;
  node.style.width = `${width}px`;
  // Rounding or a balanced rewrap can push a line over; keep the max width
  // rather than add a line.
  if (node.offsetHeight > height || node.scrollWidth > node.clientWidth) {
    node.style.width = "";
  }
}

/** The line boxes of every text node and inline element under `root`. */
function inlineRects(root: HTMLElement, range: Range): DOMRect[] {
  const rects: DOMRect[] = [];
  const visit = (parent: Node) => {
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        range.selectNodeContents(child);
        rects.push(...Array.from(range.getClientRects()));
        continue;
      }
      if (!(child instanceof Element)) continue;
      // Radix repeats the content in a visually hidden `role="tooltip"` copy
      // for screen readers; only the visible content counts.
      if (child.getAttribute("role") === "tooltip") continue;
      const display = getComputedStyle(child).display;
      if (display === "none") continue;
      if (display.startsWith("inline") || child instanceof SVGElement) {
        rects.push(...Array.from(child.getClientRects()));
      }
      if (!(child instanceof SVGElement)) visit(child);
    }
  };
  visit(root);
  return rects.filter((rect) => rect.width > 0);
}
