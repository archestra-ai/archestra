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
  xl: "max-w-4xl",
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
  /** sm 384px, md 448px (default), lg 672px, xl 896px wide. */
  size?: keyof typeof sizeClass;
  /**
   * Holds the dialog at its full height (85% of the window) whatever the
   * body holds, so a dialog whose steps change its content (a wizard, a list
   * that filters) doesn't jump. The body fills the space and scrolls.
   */
  fixedHeight?: boolean;
  /**
   * Wraps the body and footer in a form, so Enter in a field submits it. Give
   * the primary button `type="submit"` and the others `type="button"`.
   */
  onSubmit?: (event: React.FormEvent<HTMLFormElement>) => void;
  /** Leave out the corner close button; Esc, outside click and the footer still close. */
  hideClose?: boolean;
  /**
   * `false` keeps Esc and a click outside from closing it, for a dialog that
   * follows work under way: only its own buttons close it.
   */
  dismissible?: boolean;
};

/**
 * The kit's modal dialog: title, optional description, body, footer.
 * Always controlled (`open` / `onOpenChange`). Space, not rules, sets the
 * header and footer apart from the body: 16px each side. Without a body,
 * title, description and actions sit together as one block, as a
 * confirmation does.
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
  fixedHeight = false,
  onSubmit,
  hideClose = false,
  dismissible = true,
}: DialogProps) {
  // Dialogs here open from state, not a Radix trigger, so Radix has nothing
  // to return focus to on close and focus drops to <body>. Capture the opener
  // and restore it (WCAG 2.4.3).
  const openerRef = React.useRef<HTMLElement | null>(null);
  const hasBody = children !== undefined && children !== null;

  const body = hasBody && (
    <div
      data-kit
      data-slot="dialog-body"
      // 4px top and bottom keep a first or last control's focus ring inside
      // the scroll box; the header and footer bring the other 12px.
      className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-4 py-1"
    >
      {children}
    </div>
  );
  const actions = footer && (
    <div
      data-kit
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 px-4 pb-4 sm:flex-row sm:justify-end",
        hasBody ? "pt-3" : "pt-4",
      )}
    >
      {footer}
    </div>
  );

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          data-kit
          data-slot="dialog-overlay"
          className="fixed inset-0 z-50 bg-black/50 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"
        />
        <DialogPrimitive.Content
          data-kit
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
          {...(dismissible
            ? {}
            : {
                onEscapeKeyDown: (event: KeyboardEvent) =>
                  event.preventDefault(),
                onInteractOutside: (event: Event) => event.preventDefault(),
              })}
          className={cn(
            "fixed top-[50%] left-[50%] z-50 flex max-h-[85dvh] w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] flex-col overflow-hidden rounded-lg border bg-background shadow-lg duration-200 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
            sizeClass[size],
            fixedHeight && "h-[85dvh]",
          )}
        >
          <div
            data-kit
            data-slot="dialog-header"
            className={cn(
              "flex flex-col gap-2 p-4",
              hasBody && "pb-3",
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
              data-kit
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
  /**
   * Keeps the confirm button off while something it depends on loads (the
   * list of what a removal breaks).
   */
  confirmDisabled?: boolean;
  /**
   * Arms the confirm button only after this long open, counting down on the
   * button ("Delete (3)"), for removals that break other things.
   */
  confirmDelayMs?: number;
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
  confirmDisabled = false,
  confirmDelayMs = 0,
}: ConfirmDialogProps) {
  const { armed, secondsLeft } = useCountdown(open, confirmDelayMs);
  const arming = !armed;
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
            disabled={isPending || confirmDisabled || arming}
            onClick={(event) => {
              // `isPending` arrives a render after the click that started the
              // request, and the second click of a double click lands in that
              // gap. The browser counts the clicks, so refuse the second.
              if (event.detail > 1 || !open || isPending) return;
              if (confirmDisabled || arming) return;
              onConfirm();
            }}
          >
            {isPending
              ? pendingLabel
              : arming
                ? `${confirmLabel} (${secondsLeft})`
                : confirmLabel}
          </Button>
        </>
      }
    />
  );
}

/**
 * Counts `delayMs` down from when `open` turns on. `armed` stays false from
 * the first render until the time is up, so the button is never live for a
 * frame before the count starts.
 */
function useCountdown(open: boolean, delayMs: number) {
  const seconds = Math.ceil(delayMs / 1000);
  const [left, setLeft] = React.useState(seconds);
  const [armed, setArmed] = React.useState(delayMs <= 0);
  React.useEffect(() => {
    if (delayMs <= 0) {
      setArmed(true);
      return;
    }
    setArmed(false);
    setLeft(Math.ceil(delayMs / 1000));
    if (!open) return;
    const endsAt = Date.now() + delayMs;
    const timer = window.setInterval(() => {
      const next = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
      setLeft(next);
      if (next === 0) {
        setArmed(true);
        window.clearInterval(timer);
      }
    }, 250);
    return () => window.clearInterval(timer);
  }, [open, delayMs]);
  return { armed, secondsLeft: left };
}

export { ConfirmDialog, Dialog, type ConfirmDialogProps, type DialogProps };
