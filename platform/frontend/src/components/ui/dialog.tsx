"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { XIcon } from "lucide-react";
import * as React from "react";

import { DialogContentContext } from "@/components/ui/dialog-content-context";
import { isToastTarget, useModalLayerRoot } from "@/components/ui/toast-layer";
import { cn } from "@/lib/utils/tailwind";

/**
 * Low-level dialog primitives.
 *
 * Prefer the shared wrappers for normal product dialogs:
 * - `StandardDialog`
 * - `StandardFormDialog`
 * - `DeleteConfirmDialog`
 *
 * Use these primitives directly only for intentionally custom layouts.
 */
function Dialog({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  // Toasts move out of the footer's corner while this dialog is open.
  const onOpenChange = useModalLayerRoot(props);
  return (
    <DialogPrimitive.Root
      data-slot="dialog"
      {...props}
      onOpenChange={onOpenChange}
    />
  );
}

function DialogTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

function DialogClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-50 bg-black/50",
        className,
      )}
      {...props}
    />
  );
}

/**
 * Low-level dialog content shell for custom modal layouts.
 *
 * If your dialog fits the standard product shell, prefer `StandardDialog`,
 * `StandardFormDialog`, or `DeleteConfirmDialog` instead of assembling the
 * primitives manually.
 */
function DialogContent({
  className,
  children,
  showCloseButton = true,
  overlayClassName,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onInteractOutside,
  onScroll,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean;
  /** Override the backdrop, e.g. a heavier dim for immersive surfaces. */
  overlayClassName?: string;
}) {
  // Almost every dialog in the app is controlled via `open`/`onOpenChange`
  // without a `DialogTrigger`, so Radix has no trigger ref to restore focus to
  // on close (it suppresses its own fallback), and keyboard focus drops to
  // <body>. Capture the opener ourselves and restore it (WCAG 2.4.3).
  const returnFocusRef = React.useRef<HTMLElement | null>(null);
  // `overflow-hidden` below makes this element a scrollport on purpose, and a
  // scrollport with no scrollbar can still be scrolled *programmatically*:
  // `scrollIntoView()` on anything in the body — a field the browser focuses,
  // validation jumping to the first error, an in-page anchor — walks every
  // scrollable ancestor and drags this one along too. That slides the header
  // out of view and strands the sticky footer mid-dialog above a band of dead
  // space, and with no scrollbar nothing can put it back. The body has its own
  // scroll container; that is the one that should move, so pin this at the
  // origin.
  const pinToOrigin = (event: React.UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    if (el.scrollTop !== 0) el.scrollTop = 0;
    if (el.scrollLeft !== 0) el.scrollLeft = 0;
    onScroll?.(event);
  };
  return (
    <DialogPortal data-slot="dialog-portal">
      <DialogOverlay className={overlayClassName} />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        onOpenAutoFocus={(event) => {
          // Fires before Radix moves focus into the dialog, so the active
          // element is still the control that opened it.
          returnFocusRef.current =
            document.activeElement instanceof HTMLElement &&
            document.activeElement !== document.body &&
            document.activeElement !== document.documentElement
              ? document.activeElement
              : null;
          onOpenAutoFocus?.(event);
        }}
        onCloseAutoFocus={(event) => {
          onCloseAutoFocus?.(event);
          if (event.defaultPrevented) return;
          event.preventDefault();
          if (
            document.activeElement instanceof HTMLElement &&
            document.activeElement !== document.body &&
            document.activeElement !== document.documentElement
          ) {
            return;
          }
          const opener = returnFocusRef.current;
          if (opener?.isConnected) {
            opener.focus();
          }
        }}
        onInteractOutside={(event) => {
          // A toast is drawn outside the dialog, so closing it (or using its
          // action) reads as a click outside. It must not close the dialog
          // and drop the form: see `toast-layer.ts`.
          if (isToastTarget(event.target)) event.preventDefault();
          onInteractOutside?.(event);
        }}
        onScroll={pinToOrigin}
        className={cn(
          // Please keep this class when updating dialog component
          // `overflow-hidden` is load-bearing: it makes DialogContent the
          // scrollport for DialogStickyFooter's `sticky bottom-0`. Without it
          // the sticky offset resolves against the document viewport in
          // untransformed layout coordinates, and the `translate-y-[-50%]`
          // centering then renders the footer mid-dialog.
          "bg-background data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 fixed top-[50%] left-[50%] z-50 flex w-full translate-x-[-50%] translate-y-[-50%] flex-col overflow-hidden rounded-lg border pt-4 shadow-lg outline-none duration-200 max-w-4xl max-h-[90dvh]",
          className,
        )}
        {...props}
      >
        <DialogContentContext.Provider value={true}>
          {children}
        </DialogContentContext.Provider>
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            className="ring-offset-background focus:ring-ring data-[state=open]:bg-accent data-[state=open]:text-muted-foreground absolute top-3 right-3 rounded-xs p-1 opacity-70 transition-opacity hover:opacity-100 focus:ring-2 focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn(
        "flex flex-col gap-2 border-b px-4 pb-4 text-center sm:text-left",
        className,
      )}
      {...props}
    />
  );
}

function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return <DialogStickyFooter className={className} {...props} />;
}

function DialogBody({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-body"
      className={cn(
        "min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 py-4",
        className,
      )}
      {...props}
    />
  );
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn(
        "text-lg leading-none font-semibold wrap-anywhere",
        className,
      )}
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-muted-foreground text-sm wrap-anywhere", className)}
      {...props}
    />
  );
}

function DialogStickyFooter({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        // Counteract DialogContent padding and keep the footer's inner spacing
        // consistent on all sides.
        "sticky bottom-0 z-10 mt-4 rounded-b-lg border-t px-4 py-3 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        // Two stacked layers under the content, because a sticky footer has to
        // stay opaque over whatever scrolls beneath it:
        //
        //  ::before  the opaque backdrop. It lives here rather than on the
        //            element's own `bg-*` because `cn()` is tailwind-merge — a
        //            caller passing any plain `bg-…` (a warning tint, say)
        //            drops `bg-background` from the merged result, and the bar
        //            then renders semi-transparent with the content behind it
        //            reading straight through its own text. `before:bg-…` is
        //            its own merge group, so no caller class can strip it.
        //  ::after   an empty tint slot above that backdrop. Callers colour it
        //            with `after:bg-…` and cannot replace the backdrop by
        //            accident; left alone it is transparent and inert.
        //
        // Children clear both via the `relative z-10` below, so they stay
        // legible and clickable through the overlays.
        "before:absolute before:inset-0 before:rounded-b-lg before:bg-background before:content-['']",
        "after:absolute after:inset-0 after:rounded-b-lg after:content-['']",
        "[&>*]:relative [&>*]:z-10",
        // Soft lift separating the bar from whatever scrolls under it. The
        // hairline above it is `border-t`, not a shadow layer. The colour must
        // be a fixed dark shadow, not `foreground`: `foreground` inverts to
        // near-white in dark themes, turning the lift into a glowing halo above
        // the footer. A real drop shadow is dark in both themes — matching the
        // black-based `--shadow-*` tokens — and just fades to near-invisible
        // over dark backgrounds, where the `border-t` carries the separation.
        "shadow-[0_-12px_24px_-24px] shadow-black/20",
        className,
      )}
      {...props}
    />
  );
}

/**
 * A low-level form wrapper for dialog content that enables Enter key submission.
 *
 * Wrap your dialog body and footer inside `<DialogForm onSubmit={handler}>` to
 * allow pressing Enter to trigger the primary action. The primary action button
 * should use `type="submit"` and cancel/secondary buttons should use `type="button"`.
 *
 * Prefer `StandardFormDialog` for standard product dialogs so consumers do not
 * need to assemble header/body/footer pieces by hand.
 *
 * @example
 * ```tsx
 * <DialogContent>
 *   <DialogHeader>...</DialogHeader>
 *   <DialogForm onSubmit={handleSave}>
 *     <Input ... />
 *     <DialogFooter>
 *       <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
 *       <Button type="submit">Save</Button>
 *     </DialogFooter>
 *   </DialogForm>
 * </DialogContent>
 * ```
 */
function DialogForm({
  className,
  onSubmit,
  autoComplete = "off",
  ...props
}: React.ComponentProps<"form"> & {
  onSubmit: (e: React.FormEvent<HTMLFormElement>) => void;
}) {
  return (
    <form
      data-slot="dialog-form"
      className={cn("contents", className)}
      autoComplete={autoComplete}
      onSubmit={(e) => {
        e.preventDefault();
        // Portaled dialog events still bubble through the React tree. Keep a
        // dialog opened from another form from submitting that ancestor too.
        e.stopPropagation();
        onSubmit(e);
      }}
      {...props}
    />
  );
}

export {
  DialogBody,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogForm,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogStickyFooter,
  DialogTitle,
  DialogTrigger,
};
