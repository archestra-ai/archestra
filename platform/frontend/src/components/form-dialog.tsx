"use client";

import type * as React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { FormDialogViewContext } from "@/components/form-dialog-view";

import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogStickyFooter,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DialogDismissProvider,
  UnsavedChangesDialog,
  useDialogDirtyState,
  useUnsavedChangesGuard,
} from "@/components/unsaved-changes-guard";
import { cn } from "@/lib/utils/tailwind";

type DialogSize = "small" | "medium" | "large";

export type FormDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string | React.ReactNode;
  description?: string | React.ReactNode;
  /**
   * Shown beside the title, such as a status chip. It sits outside the title
   * element, so the dialog's accessible name stays the title alone.
   */
  titleAdornment?: React.ReactNode;
  /**
   * An action for the dialog as a whole. It takes the close button's corner,
   * so a dialog that sets one must be closable another way (a footer button
   * and outside-click both still work).
   */
  headerAction?: React.ReactNode;
  /** Metadata on the right of the title and description, before the close button. */
  headerExtra?: React.ReactNode;
  size?: DialogSize;
  children: React.ReactNode;
  preventCloseOnInteractOutside?: boolean;
  /** Block Esc from closing — the X button stays the only dismissal. */
  preventCloseOnEscape?: boolean;
  /**
   * For a dialog that shows something exactly once, such as a new API key or
   * client secret: Esc and a click outside do nothing, so a stray key or click
   * cannot lose it. The dialog closes only by its ✕ or its footer button, both
   * of which are a deliberate click on a control that says "close".
   */
  requireExplicitClose?: boolean;
  /**
   * When the form holds unsaved data, closing it (Esc, outside-click, or the
   * X button) shows a "Discard unsaved changes?" confirmation instead of
   * silently dropping the edits.
   *
   * Pass it when the caller knows what counts as unsaved (a form library's
   * dirty flag, a comparison with what was loaded). Left undefined, the
   * dialog guards typed text on its own (`useTypedText`), so a dialog nobody
   * wired still does not lose what was typed into it. `false` turns the
   * guard off.
   */
  isDirty?: boolean;
  className?: string;
  onClick?: React.MouseEventHandler<HTMLDivElement>;
  /** Extra classes for the header block, e.g. `border-b-0` to drop its rule. */
  headerClassName?: string;
  /** Receives focus when the dialog opens instead of the first body control. */
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  /** The opener when the dialog was launched from a transient menu or listbox. */
  returnFocusRef?: React.RefObject<HTMLElement | null>;
};

// Flex column + overflow-hidden come from the base DialogContent.
const sizeClasses: Record<DialogSize, string> = {
  small: "max-w-md max-h-[85vh]",
  medium: "max-w-2xl max-h-[85vh]",
  large: "max-w-5xl h-[90vh]",
};

export function FormDialog({
  open,
  onOpenChange,
  title,
  description,
  titleAdornment,
  headerAction,
  headerExtra,
  size = "medium",
  children,
  preventCloseOnInteractOutside,
  preventCloseOnEscape,
  requireExplicitClose = false,
  isDirty,
  className,
  headerClassName,
  initialFocusRef,
  returnFocusRef,
  onClick,
}: FormDialogProps) {
  const [view, setView] = useState<{
    title: string;
    description: string;
  } | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const setDialogView = useCallback(
    (next: { title: string; description: string } | null) => {
      if (next && document.activeElement instanceof HTMLElement)
        returnFocus.current = document.activeElement;
      setView(next);
    },
    [],
  );
  useEffect(() => {
    if (!view) returnFocus.current?.focus();
  }, [view]);
  const [viewDirty, setViewDirty] = useState(false);
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) {
      setView(null);
      setViewDirty(false);
    }
  }, [open]);
  const dirtyState = useDialogDirtyState({ open, isDirty });
  const readDirty = dirtyState.isDirty;
  const guard = useUnsavedChangesGuard({
    open,
    isDirty: () => viewDirty || readDirty(),
    onOpenChange,
  });
  const displayedTitle = view?.title ?? title;
  const displayedDescription = view?.description ?? description;
  // The DialogTitle/DialogDescription elements persist across wizard steps,
  // so a title that switches between a string and an element would delete a
  // bare text node in place — which crashes React once Chrome page-translate
  // has re-parented it into a <font> wrapper (facebook/react#11538). Keying
  // the wrapper span by the string content swaps a whole element on every
  // string<->element or string<->string change instead.
  const titleElement = (
    <DialogTitle className={headerAction ? undefined : "px-6 sm:pl-0"}>
      <span key={typeof displayedTitle === "string" ? displayedTitle : "node"}>
        {displayedTitle}
      </span>
    </DialogTitle>
  );

  const headerContent = (
    <>
      {titleAdornment ? (
        <div className="flex items-center gap-2">
          {titleElement}
          {titleAdornment}
        </div>
      ) : (
        titleElement
      )}
      {displayedDescription && (
        <DialogDescription>
          <span
            key={
              typeof displayedDescription === "string"
                ? displayedDescription
                : "node"
            }
          >
            {displayedDescription}
          </span>
        </DialogDescription>
      )}
    </>
  );

  return (
    <>
      <Dialog open={open} onOpenChange={guard.handleOpenChange}>
        <DialogContent
          ref={dirtyState.ref}
          className={cn(sizeClasses[size], className)}
          showCloseButton={!headerAction}
          {...(displayedDescription ? {} : { "aria-describedby": undefined })}
          onClick={onClick}
          onInteractOutside={
            preventCloseOnInteractOutside || requireExplicitClose
              ? (e) => e.preventDefault()
              : undefined
          }
          onEscapeKeyDown={
            preventCloseOnEscape || requireExplicitClose
              ? (e) => e.preventDefault()
              : undefined
          }
          onCloseAutoFocus={
            returnFocusRef &&
            ((event) => {
              const opener = returnFocusRef.current;
              if (opener?.isConnected) {
                event.preventDefault();
                opener.focus();
              }
            })
          }
          onOpenAutoFocus={
            initialFocusRef
              ? (event) => {
                  event.preventDefault();
                  initialFocusRef.current?.focus();
                }
              : undefined
          }
        >
          <DialogDismissProvider requestClose={guard.requestClose}>
            {/* Takes the close button's corner, so the title and description
                keep the full width instead of wrapping around it. */}
            {headerAction && (
              <div className="absolute top-3 right-3 z-10">{headerAction}</div>
            )}
            <DialogHeader
              className={cn(headerAction && "pr-36", headerClassName)}
            >
              {!view && headerExtra ? (
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
                  <div className="min-w-0 space-y-1.5">{headerContent}</div>
                  <div className="min-w-0 shrink-0 sm:mr-6 sm:pt-0.5">
                    {headerExtra}
                  </div>
                </div>
              ) : (
                headerContent
              )}
            </DialogHeader>
            <FormDialogViewContext.Provider
              value={{
                setView: setDialogView,
                setDirty: setViewDirty,
                body,
                footer,
              }}
            >
              <div hidden={!!view} className={view ? undefined : "contents"}>
                {children}
              </div>
              {view && (
                <>
                  <DialogBody>
                    <div ref={setBody} />
                  </DialogBody>
                  <DialogStickyFooter className="mt-0">
                    <div
                      ref={setFooter}
                      className="flex w-full justify-end gap-2"
                    />
                  </DialogStickyFooter>
                </>
              )}
            </FormDialogViewContext.Provider>
          </DialogDismissProvider>
        </DialogContent>
      </Dialog>
      <UnsavedChangesDialog
        open={guard.confirmOpen}
        onKeepEditing={guard.keepEditing}
        onDiscard={guard.discardChanges}
        routerRef={guard.routerRef}
      />
    </>
  );
}
