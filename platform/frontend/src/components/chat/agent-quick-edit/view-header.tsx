"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { ChevronLeft, XIcon } from "lucide-react";
import { createContext, type ReactNode, useContext } from "react";
import { Button as KitButton } from "@/components/kit/button";
import { Button } from "@/components/ui/button";
import { DialogClose } from "@/components/ui/dialog";

type QuickEditVariant = "dialog" | "kit";

const QuickEditVariantContext = createContext<QuickEditVariant>("dialog");

/**
 * Draws the quick-edit views' header and footer with kit parts, for a
 * `/next` page that opens a view (add tools, choose tools, knowledge,
 * subagents) in a kit `Dialog`. The views' data, saving and behaviour stay
 * the same; the chat composer's dialog, which has no provider, keeps its
 * look. Close still closes the enclosing Radix dialog.
 */
export function QuickEditVariantProvider({
  variant,
  children,
}: {
  variant: QuickEditVariant;
  children: ReactNode;
}) {
  return (
    <QuickEditVariantContext.Provider value={variant}>
      {children}
    </QuickEditVariantContext.Provider>
  );
}

/**
 * Header for every view below the agent's settings: a back button named after
 * where it returns, the view's title, and close. The back target is named
 * rather than a bare "Back" because the views nest two deep.
 */
export function QuickEditViewHeader({
  backLabel,
  onBack,
  title,
  icon,
}: {
  backLabel: string;
  onBack: () => void;
  title: string;
  icon?: ReactNode;
}) {
  const variant = useContext(QuickEditVariantContext);
  if (variant === "kit") {
    return (
      <div className="flex shrink-0 items-center gap-2 border-b py-3 pr-4 pl-2">
        <KitButton
          type="button"
          variant="ghost"
          onClick={onBack}
          className="min-w-0"
        >
          <ChevronLeft aria-hidden />
          <span className="truncate">{backLabel}</span>
        </KitButton>
        <span className="text-muted-foreground" aria-hidden="true">
          /
        </span>
        {icon}
        <h2 className="min-w-0 flex-1 truncate text-base font-medium text-strong">
          {title}
        </h2>
        <DialogPrimitive.Close asChild>
          <KitButton type="button" variant="ghost" icon aria-label="Close">
            <XIcon aria-hidden />
          </KitButton>
        </DialogPrimitive.Close>
      </div>
    );
  }
  return (
    <div className="flex shrink-0 items-center gap-2 border-b py-2.5 pr-3 pl-2">
      <Button variant="ghost" size="sm" onClick={onBack} className="min-w-0">
        <ChevronLeft />
        <span className="truncate">{backLabel}</span>
      </Button>
      <span className="text-muted-foreground" aria-hidden="true">
        /
      </span>
      {icon}
      <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</h2>
      <DialogClose asChild>
        <Button variant="ghost" size="icon-sm" aria-label="Close">
          <XIcon />
        </Button>
      </DialogClose>
    </div>
  );
}

/** The bordered footer every quick-edit view shares. */
export function QuickEditFooter({ children }: { children: ReactNode }) {
  const variant = useContext(QuickEditVariantContext);
  return (
    <div
      className={
        variant === "kit"
          ? "flex shrink-0 flex-wrap items-center justify-between gap-3 border-t px-4 py-3"
          : "flex shrink-0 items-center justify-between gap-3 border-t px-4 py-2.5"
      }
    >
      {children}
    </div>
  );
}
