"use client";

import { ChevronDown } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { cn } from "@/lib/utils/tailwind";

/**
 * "Show details": the toggle and what it opens, as one block. It stays folded
 * until asked for. Used by the Disconnect dialog and the approval rows.
 */
export function DetailsFold({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const contentId = useId();
  return (
    <div className="rounded-lg border bg-muted/30 text-xs">
      <UnstyledButton
        type="button"
        aria-expanded={open}
        aria-controls={open ? contentId : undefined}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <span>{open ? "Hide details" : "Show details"}</span>
        <ChevronDown
          className={cn("size-3.5 transition-transform", open && "rotate-180")}
        />
      </UnstyledButton>
      {open && (
        <div
          id={contentId}
          className="space-y-1.5 border-t px-3 py-2 text-muted-foreground"
        >
          {children}
        </div>
      )}
    </div>
  );
}
