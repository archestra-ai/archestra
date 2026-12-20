"use client";

import * as CollapsiblePrimitive from "@radix-ui/react-collapsible";
import { ChevronDown } from "lucide-react";
import type * as React from "react";

import { Button } from "@/components/kit/button";
import { cn } from "@/lib/utils/tailwind";

/**
 * A row that opens more under it: a full-width ghost button with a chevron
 * that turns when open, then the content under a rule. For help or details
 * most people skip ("How to connect"), at the foot of a card.
 */
export function Disclosure({
  title,
  open,
  onOpenChange,
  children,
  className,
}: {
  title: React.ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <CollapsiblePrimitive.Root
      open={open}
      onOpenChange={onOpenChange}
      className={cn("group/disclosure", className)}
    >
      <CollapsiblePrimitive.Trigger asChild>
        <Button
          type="button"
          variant="ghost"
          className="h-12 w-full justify-start gap-2 rounded-none px-4 font-medium focus-visible:ring-inset"
        >
          <ChevronDown
            aria-hidden
            className="-rotate-90 text-muted-foreground transition-transform group-data-[state=open]/disclosure:rotate-0 motion-reduce:transition-none"
          />
          {title}
        </Button>
      </CollapsiblePrimitive.Trigger>
      <CollapsiblePrimitive.Content className="border-t p-4">
        {children}
      </CollapsiblePrimitive.Content>
    </CollapsiblePrimitive.Root>
  );
}
