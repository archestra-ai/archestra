"use client";

import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import * as React from "react";

/**
 * A hint on hover and keyboard focus: `<Tooltip content="…"><Button/></Tooltip>`.
 * The one child is the trigger and must take a ref and focus (a kit `Button`,
 * a link, a focusable span). A disabled control will not fire hover events:
 * give it `aria-disabled` instead of `disabled`. Empty `content` renders the
 * child alone.
 *
 * Opens at once (no delay), 12px text, at most 320px wide. Each tooltip brings
 * its own provider, so none is needed above it.
 *
 * The look is the app's current tooltip; the surface (border, shadow, motion)
 * changes here and nowhere else.
 */
/** Inside a row's actions cell tooltips are off (see `Td actions`). */
const TooltipsOffContext = React.createContext(false);

/** Turns off every kit `Tooltip` inside it. */
function NoTooltips({ children }: { children: React.ReactNode }) {
  return (
    <TooltipsOffContext.Provider value={true}>
      {children}
    </TooltipsOffContext.Provider>
  );
}

function Tooltip({
  content,
  side = "top",
  align = "center",
  children,
}: {
  content: React.ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  children: React.ReactElement;
}) {
  const off = React.useContext(TooltipsOffContext);
  if (off || content === null || content === undefined || content === "") {
    return children;
  }
  return (
    <TooltipPrimitive.Provider delayDuration={0}>
      <TooltipPrimitive.Root data-kit data-slot="tooltip">
        <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            data-kit
            data-slot="tooltip-content"
            side={side}
            align={align}
            sideOffset={4}
            ref={shrinkToWrappedText}
            className="z-50 w-fit max-w-xs origin-(--radix-tooltip-content-transform-origin) rounded-md border bg-popover px-3 py-2 text-xs text-balance text-popover-foreground shadow-md animate-in fade-in-0 zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
          >
            {content}
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}

export { NoTooltips, Tooltip };

// ===

/**
 * Wrapped text leaves its box as wide as the max width allows, and
 * `text-balance` only evens out the lines inside it, so a multi-line tooltip
 * shows a band of empty space on its right. CSS cannot shrink a box to its
 * widest wrapped line, so this measures the inline content at any depth and
 * sets the width to the furthest right edge it reaches. Content that already
 * reaches the right edge is left alone, and a width that would rewrap the
 * content is undone. (Same behaviour as the app's current tooltip.)
 */
function shrinkToWrappedText(node: HTMLDivElement | null) {
  if (!node) return;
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
