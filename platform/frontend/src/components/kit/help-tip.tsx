"use client";

import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { CircleHelp } from "lucide-react";
import * as React from "react";

import { PlainButton } from "@/components/kit/button";
import { cn } from "@/lib/utils/tailwind";

/**
 * A small "?" after a label or column heading that explains it on hover or
 * keyboard focus: `<HelpTip topic="Weight">Share of traffic…</HelpTip>`.
 *
 * It opens when the pointer rests on it or the keyboard reaches it, not when
 * a script moves focus there (a dialog opening, a row being added), so it
 * never pops up on its own. The button's name is "About {topic}".
 */
function HelpTip({
  topic,
  children,
  side = "top",
  className,
}: {
  /** What the tip explains, for the button's name: "About Weight". */
  topic: string;
  children: React.ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  className?: string;
}) {
  const [open, setOpen] = React.useState(false);
  React.useEffect(listenForTab, []);
  return (
    <TooltipPrimitive.Provider delayDuration={0}>
      <TooltipPrimitive.Root open={open} onOpenChange={setOpen}>
        <TooltipPrimitive.Trigger asChild>
          <PlainButton
            aria-label={`About ${topic}`}
            data-kit
            data-slot="help-tip"
            className={cn(
              "inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50",
              className,
            )}
            // Focus moved by a script doesn't open it; Tab does.
            onFocus={(event) => {
              if (!reachedByTab()) event.preventDefault();
            }}
            // Radix closes a tooltip when its trigger is pressed. A click
            // here means "show me", so it opens (and stays open) instead.
            onPointerDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.preventDefault();
              setOpen(true);
            }}
          >
            <CircleHelp aria-hidden className="size-3.5" />
          </PlainButton>
        </TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            side={side}
            sideOffset={4}
            className="z-50 max-w-xs rounded-md border bg-popover px-3 py-2 text-xs text-balance text-popover-foreground shadow-md animate-in fade-in-0 zoom-in-95"
          >
            {children}
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}

// ===

/**
 * When Tab was last pressed. Focus that arrives right after it came from the
 * keyboard; focus moved by a script (a dialog opening, a row added) did not,
 * even when the browser would draw a focus ring for it.
 */
let lastTabAt = 0;
let listening = false;

function listenForTab() {
  if (listening || typeof document === "undefined") return;
  listening = true;
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Tab") lastTabAt = Date.now();
    },
    true,
  );
}

function reachedByTab() {
  return Date.now() - lastTabAt < 500;
}

export { HelpTip };
