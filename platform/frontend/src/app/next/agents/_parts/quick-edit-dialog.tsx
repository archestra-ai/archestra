"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import type { ReactNode } from "react";
import { QuickEditVariantProvider } from "@/components/chat/agent-quick-edit/view-header";

/**
 * The chat composer's agent pickers (add tools, choose tools, subagents,
 * knowledge) in a kit-styled modal. Each view brings its own header (back,
 * title, close) and footer, so this is the surface alone: the kit `Dialog`
 * would add a second title bar and pad the view. The views save as they
 * change; the page's bar does not wait for them.
 */
export function QuickEditDialog({
  open,
  onOpenChange,
  title,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dialog's accessible name; the view shows its own heading. */
  title: string;
  children: ReactNode;
}) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          // Toasts (Undo) render outside the dialog; using one is not a
          // click away from it.
          onInteractOutside={(event) => {
            if (
              event.target instanceof Element &&
              event.target.closest("[data-sonner-toaster]")
            ) {
              event.preventDefault();
            }
          }}
          className="fixed top-[50%] left-[50%] z-50 flex h-[700px] max-h-[85dvh] w-[calc(100%-2rem)] max-w-3xl translate-x-[-50%] translate-y-[-50%] flex-col overflow-hidden rounded-lg border bg-background shadow-lg duration-200 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95"
        >
          <DialogPrimitive.Title className="sr-only">
            {title}
          </DialogPrimitive.Title>
          <QuickEditVariantProvider variant="kit">
            {children}
          </QuickEditVariantProvider>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
