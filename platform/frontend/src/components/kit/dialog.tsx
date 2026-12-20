"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { XIcon } from "lucide-react";
import * as React from "react";

import { Button } from "@/components/kit/button";
import { cn } from "@/lib/utils/tailwind";

const sizeClass = {
  sm: "max-w-sm",
  md: "max-w-md",
  lg: "max-w-2xl",
} as const;

type DialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 18px medium; the dialog's accessible name. */
  title: React.ReactNode;
  /** 14px muted line under the title. */
  description?: React.ReactNode;
  /** The body. It scrolls on its own; the title and footer stay put. */
  children?: React.ReactNode;
  /** Actions, right-aligned: kit `Button`s, the primary one last. */
  footer?: React.ReactNode;
  /** sm 384px, md 448px (default), lg 672px wide. */
  size?: keyof typeof sizeClass;
  /**
   * Wraps the body and footer in a form, so Enter in a field submits it. Give
   * the primary button `type="submit"` and the others `type="button"`.
   */
  onSubmit?: (event: React.FormEvent<HTMLFormElement>) => void;
  /** Leave out the corner close button; Esc, outside click and the footer still close. */
  hideClose?: boolean;
};

/**
 * The kit's modal dialog: title, optional description, body, footer.
 * Always controlled (`open` / `onOpenChange`). With a body, the header and
 * footer are ruled off from it; without one, title, description and actions
 * sit together as one block, as a confirmation does.
 *
 * The look is the app's current dialog, title at the type scale's 18px; the
 * surface (border, shadow, motion) changes here and nowhere else.
 */
function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  size = "md",
  onSubmit,
  hideClose = false,
}: DialogProps) {
  // Dialogs here open from state, not a Radix trigger, so Radix has nothing
  // to return focus to on close and focus drops to <body>. Capture the opener
  // and restore it (WCAG 2.4.3).
  const openerRef = React.useRef<HTMLElement | null>(null);
  const hasBody = children !== undefined && children !== null;

  const body = hasBody && (
    <div
      data-slot="dialog-body"
      className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-4"
    >
      {children}
    </div>
  );
  const actions = footer && (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 px-4 sm:flex-row sm:justify-end",
        hasBody
          ? "border-t py-3 shadow-[0_-12px_24px_-24px] shadow-black/20"
          : "py-4",
      )}
    >
      {footer}
    </div>
  );

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          data-slot="dialog-overlay"
          className="fixed inset-0 z-50 bg-black/50 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"
        />
        <DialogPrimitive.Content
          data-slot="dialog"
          // Without a description Radix warns unless this is explicitly unset.
          {...(description ? {} : { "aria-describedby": undefined })}
          onOpenAutoFocus={() => {
            // Fires before focus moves in, so this is still the opener.
            openerRef.current =
              document.activeElement instanceof HTMLElement
                ? document.activeElement
                : null;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (openerRef.current?.isConnected) openerRef.current.focus();
          }}
          className={cn(
            "fixed top-[50%] left-[50%] z-50 flex max-h-[85dvh] w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] flex-col overflow-hidden rounded-lg border bg-background shadow-lg duration-200 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
            sizeClass[size],
          )}
        >
          <div
            data-slot="dialog-header"
            className={cn(
              "flex flex-col gap-2 p-4",
              hasBody && "border-b",
              !hasBody && footer && "pb-0",
              !hideClose && "pr-12",
            )}
          >
            <DialogPrimitive.Title className="text-lg leading-none font-medium text-strong wrap-anywhere">
              {title}
            </DialogPrimitive.Title>
            {description && (
              <DialogPrimitive.Description className="text-sm text-muted-foreground wrap-anywhere">
                {description}
              </DialogPrimitive.Description>
            )}
          </div>
          {onSubmit ? (
            <form
              className="contents"
              autoComplete="off"
              onSubmit={(event) => {
                event.preventDefault();
                // Portaled events still bubble through the React tree: keep a
                // dialog opened from another form from submitting that one too.
                event.stopPropagation();
                onSubmit(event);
              }}
            >
              {body}
              {actions}
            </form>
          ) : (
            <>
              {body}
              {actions}
            </>
          )}
          {!hideClose && (
            <DialogPrimitive.Close
              data-slot="dialog-close"
              className="absolute top-3 right-3 rounded-xs p-1 opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:outline-hidden [&_svg]:size-4"
            >
              <XIcon aria-hidden="true" />
              <span className="sr-only">Close</span>
            </DialogPrimitive.Close>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

type ConfirmDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A question naming the thing, such as "Delete Production key?". */
  title: React.ReactNode;
  /** What happens next, such as "Apps using this key stop working right away." */
  description?: React.ReactNode;
  onConfirm: () => unknown;
  /** Disables the confirm button and shows `pendingLabel`. */
  isPending?: boolean;
  confirmLabel?: string;
  pendingLabel?: string;
  /** destructive (default) for removals; primary for irreversible but harmless steps. */
  variant?: "destructive" | "primary";
};

/**
 * Asks before an action that cannot be taken back. Cancel takes focus when it
 * opens, so Enter or a stray Space cancels rather than confirms. The dialog
 * stays open while `isPending`; the caller closes it on success.
 */
function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  onConfirm,
  isPending = false,
  confirmLabel = "Delete",
  pendingLabel = "Deleting…",
  variant = "destructive",
}: ConfirmDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      size="md"
      hideClose
      footer={
        <>
          <Button type="button" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            variant={variant}
            disabled={isPending}
            onClick={(event) => {
              // `isPending` arrives a render after the click that started the
              // request, and the second click of a double click lands in that
              // gap. The browser counts the clicks, so refuse the second.
              if (event.detail > 1 || !open || isPending) return;
              onConfirm();
            }}
          >
            {isPending ? pendingLabel : confirmLabel}
          </Button>
        </>
      }
    />
  );
}

export { ConfirmDialog, Dialog, type ConfirmDialogProps, type DialogProps };
