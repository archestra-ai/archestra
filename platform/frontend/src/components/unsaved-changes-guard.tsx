"use client";

import * as realNextNavigation from "next/dist/client/components/navigation";
import {
  AppRouterContext,
  type AppRouterInstance,
} from "next/dist/shared/lib/app-router-context.shared-runtime";
import { useRouter } from "next/navigation";
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogForm,
  DialogHeader,
  DialogStickyFooter,
  DialogTitle,
} from "@/components/ui/dialog";

import { navigationGuard } from "@/lib/navigation-guard";
import { isSameWindowOrigin } from "@/lib/utils/origin";
import { resolveCloseAttempt } from "./unsaved-changes-guard-utils";
import { useTypedText } from "./use-typed-text";

// Lets footer buttons rendered inside a guarded dialog (e.g. Cancel) close it
// through the same dirty check as Esc/backdrop/X. FormDialog provides this;
// DialogCancelButton consumes it.
const DialogDismissContext = createContext<(() => void) | null>(null);

export function DialogDismissProvider({
  requestClose,
  children,
}: {
  requestClose: () => void;
  children: ReactNode;
}) {
  return (
    <DialogDismissContext.Provider value={requestClose}>
      {children}
    </DialogDismissContext.Provider>
  );
}

/**
 * A Cancel/Close button for use inside a guarded FormDialog. Routes its close
 * through the dialog's unsaved-changes guard, so clicking it on a dirty form
 * shows the same confirmation as Esc/backdrop/X (and closes immediately when
 * the form is clean or unguarded).
 */
export function DialogCancelButton({
  children = "Cancel",
  onClick,
  ...props
}: ComponentProps<typeof Button>) {
  const requestClose = useContext(DialogDismissContext);
  return (
    <Button
      type="button"
      variant="outline"
      {...props}
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented) {
          requestClose?.();
        }
      }}
    >
      {children}
    </Button>
  );
}

/**
 * Guards a dialog against discarding unsaved form data. Funnels every close
 * path (Esc, outside-click, the X button, and any explicit Cancel/close
 * handler that calls `requestClose`) through a dirty check, showing a
 * confirmation before the form is discarded.
 *
 * Wire it up by passing `handleOpenChange` to the dialog's `onOpenChange`,
 * calling `requestClose()` from custom close buttons, and rendering
 * `<UnsavedChangesDialog>` with the returned confirm state.
 *
 * The dialog shells (`FormDialog`, `TabbedDialogShell`, `SetupDialog`) do
 * this for every dialog built on them. A caller that knows exactly what
 * counts as unsaved passes `isDirty`; without it the shell asks
 * {@link useDialogDirtyState}, so no dialog has to opt in to be guarded.
 */
export function useUnsavedChangesGuard({
  open,
  isDirty,
  onOpenChange,
}: {
  /**
   * When passed by an open dialog shell, in-app link clicks inside the dialog
   * are also routed through this guard so navigating away cannot silently drop
   * unsaved dialog input.
   */
  open?: boolean;
  /**
   * A function is asked at the moment something tries to close the dialog,
   * for dirtiness that is read from the form instead of kept in state.
   */
  isDirty: boolean | (() => boolean);
  onOpenChange: (open: boolean) => void;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const pendingNavigateRef = useRef<string | null>(null);
  const routerRef = useRef<AppRouterInstance | null>(null);
  const isDirtyRef = useRef(isDirty);
  const onOpenChangeRef = useRef(onOpenChange);
  useEffect(() => {
    isDirtyRef.current = isDirty;
    onOpenChangeRef.current = onOpenChange;
  });

  useEffect(() => {
    if (open === false) {
      pendingNavigateRef.current = null;
      setConfirmOpen(false);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    return attachDialogLinkGuard({
      isDirty: () =>
        typeof isDirtyRef.current === "function"
          ? isDirtyRef.current()
          : isDirtyRef.current,
      onRequestNavigate: (href) => {
        pendingNavigateRef.current = href;
        setConfirmOpen(true);
      },
      closeImmediately: () => {
        pendingNavigateRef.current = null;
        setConfirmOpen(false);
        onOpenChangeRef.current(false);
      },
    });
  }, [open]);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      pendingNavigateRef.current = null;
      const dirty =
        !nextOpen && (typeof isDirty === "function" ? isDirty() : isDirty);
      switch (resolveCloseAttempt({ nextOpen, isDirty: dirty })) {
        case "open":
          onOpenChange(true);
          break;
        case "confirm":
          setConfirmOpen(true);
          break;
        case "close":
          onOpenChange(false);
          break;
      }
    },
    [isDirty, onOpenChange],
  );

  const requestClose = useCallback(
    () => handleOpenChange(false),
    [handleOpenChange],
  );

  const keepEditing = useCallback(() => {
    pendingNavigateRef.current = null;
    setConfirmOpen(false);
  }, []);

  const discardChanges = useCallback(() => {
    const href = pendingNavigateRef.current;
    pendingNavigateRef.current = null;
    setConfirmOpen(false);
    if (href) {
      closeAllOpenDialogGuards();
      if (routerRef.current) {
        routerRef.current.push(href);
      } else {
        window.location.assign(href);
      }
      return;
    }
    onOpenChange(false);
  }, [onOpenChange]);

  return {
    handleOpenChange,
    requestClose,
    confirmOpen,
    keepEditing,
    discardChanges,
    routerRef,
  };
}

/**
 * What a dialog shell hands to {@link useUnsavedChangesGuard}: the caller's
 * own `isDirty` when it gave one (it knows its form best, including "saved,
 * nothing left to lose"), otherwise whether text has been typed into the
 * dialog (`useTypedText`). Put the returned `ref` on the dialog's content.
 */
export function useDialogDirtyState(params: {
  open: boolean;
  isDirty: boolean | undefined;
}) {
  const { open, isDirty } = params;
  const typedText = useTypedText(open && isDirty === undefined);
  const readTypedText = typedText.read;
  return {
    ref: typedText.ref,
    isDirty: useCallback(
      () => isDirty ?? readTypedText(),
      [isDirty, readTypedText],
    ),
  };
}

/**
 * Warns before a reload, a typed URL, or a closed tab discards unsaved form
 * edits. The in-app guard only sees navigations React routes.
 */
export function useBeforeUnloadWhileDirty(isDirty: boolean) {
  useEffect(() => {
    if (!isDirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (navigationGuard.isBeforeUnloadSuppressed()) return;
      event.preventDefault();
      // Older browsers only prompt when returnValue is set.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [isDirty]);
}

/**
 * Routes every in-app link click through the caller's guard while the form is
 * dirty, so a link the page does not own — the sidebar, a breadcrumb, a card
 * elsewhere on the screen — cannot silently discard unsaved edits.
 *
 * `onRequestNavigate` receives the destination and is expected to park it and
 * raise the confirmation. Capture phase, so it runs before the router's own
 * handler; a modified click (new tab), an external origin, a download, and a
 * same-page fragment are all left alone, since none of them lose the form.
 */
export function useGuardedInAppNavigation({
  isDirty,
  onRequestNavigate,
  keepsEdits,
}: {
  isDirty: boolean;
  onRequestNavigate: (href: string) => void;
  /**
   * Destinations that do not lose the form: the sub-pages of a form that
   * lives in a shared layout. Links to them go through without a question.
   */
  keepsEdits?: (pathname: string) => boolean;
}) {
  const keepsEditsRef = useRef(keepsEdits);
  useEffect(() => {
    keepsEditsRef.current = keepsEdits;
  });
  useEffect(() => {
    if (!isDirty) return;

    const guardNavigation = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const target = event.target;
      const anchor =
        target instanceof Element
          ? target.closest<HTMLAnchorElement>("a[href]")
          : null;
      if (
        !anchor ||
        anchor.target === "_blank" ||
        anchor.hasAttribute("download")
      ) {
        return;
      }
      let url: URL;
      try {
        url = new URL(anchor.href, window.location.href);
      } catch {
        return;
      }
      if (!isSameWindowOrigin(anchor)) return;
      // The page already open, whether the link carries a fragment or not.
      // Nothing is left, so nothing is lost — and a tab bar whose current tab
      // links to the current URL must not raise the confirmation.
      if (
        url.pathname === window.location.pathname &&
        url.search === window.location.search
      ) {
        return;
      }

      if (keepsEditsRef.current?.(url.pathname)) return;

      event.preventDefault();
      onRequestNavigate(`${url.pathname}${url.search}${url.hash}`);
    };

    document.addEventListener("click", guardNavigation, true);
    return () => document.removeEventListener("click", guardNavigation, true);
  }, [isDirty, onRequestNavigate]);
}

/**
 * The guard for a page rather than a dialog: while `isDirty`, every way of
 * leaving the page raises the "Discard unsaved changes?" confirmation and
 * goes on only after "Discard changes". That is an in-app link (sidebar, tab
 * bar, breadcrumb), a `router.push` from anywhere in the app (the settings
 * section list on a narrow screen, a keyboard shortcut), and the browser's
 * Back and Forward buttons (`lib/navigation-guard.ts`). A reload or a closed
 * tab gets the browser's own prompt.
 *
 * Render `<UnsavedChangesDialog>` with the returned `confirmOpen`,
 * `keepEditing` and `discardChanges`. A page with a Cancel or Back button of
 * its own sends it through `requestNavigate(href)`; a page that navigates by
 * its own decision while the form still counts as edited (after a save or a
 * delete) uses `leaveWithoutAsking(href)`. Settings pages get all of this
 * from `SettingsSaveBar` and wire nothing.
 */
export function usePageUnsavedChangesGuard(
  isDirty: boolean,
  options?: { keepsEdits?: (pathname: string) => boolean },
) {
  const pendingRef = useRef<(() => void) | null>(null);
  const pendingCancelRef = useRef<(() => void) | null>(null);
  useBeforeUnloadWhileDirty(isDirty);
  const guard = useUnsavedChangesGuard({
    isDirty,
    onOpenChange: (open) => {
      if (open) return;
      const proceed = pendingRef.current;
      pendingRef.current = null;
      pendingCancelRef.current = null;
      proceed?.();
    },
  });
  const { requestClose, keepEditing: closeConfirmation, routerRef } = guard;
  const ask = useCallback(
    (proceed: () => void, onCancel?: () => void) => {
      pendingCancelRef.current?.();
      pendingRef.current = proceed;
      pendingCancelRef.current = onCancel ?? null;
      requestClose();
    },
    [requestClose],
  );
  const leaveWithoutAsking = useCallback(
    (href: string) =>
      navigationGuard.runUnguarded(() => {
        if (routerRef.current) {
          routerRef.current.push(href);
        } else {
          window.location.assign(href);
        }
      }),
    [routerRef],
  );
  const requestNavigate = useCallback(
    (href: string) => ask(() => leaveWithoutAsking(href)),
    [ask, leaveWithoutAsking],
  );
  const keepEditing = useCallback(() => {
    const cancel = pendingCancelRef.current;
    pendingRef.current = null;
    pendingCancelRef.current = null;
    closeConfirmation();
    cancel?.();
  }, [closeConfirmation]);

  const keepsEditsRef = useRef(options?.keepsEdits);
  const askRef = useRef(ask);
  useEffect(() => {
    keepsEditsRef.current = options?.keepsEdits;
    askRef.current = ask;
  });
  useEffect(() => {
    if (!isDirty) return;
    return navigationGuard.activate({
      keepsEdits: (pathname) => keepsEditsRef.current?.(pathname) ?? false,
      ask: (proceed, onCancel) => askRef.current(proceed, onCancel),
    });
  }, [isDirty]);

  useGuardedInAppNavigation({
    isDirty,
    onRequestNavigate: requestNavigate,
    keepsEdits: options?.keepsEdits,
  });
  return { ...guard, keepEditing, requestNavigate, leaveWithoutAsking };
}

export function UnsavedChangesDialog({
  open,
  onKeepEditing,
  onDiscard,
  routerRef,
}: {
  open: boolean;
  onKeepEditing: () => void;
  onDiscard: () => void;
  routerRef?: RefObject<AppRouterInstance | null>;
}) {
  return (
    <>
      {routerRef ? <OptionalRouterBridge routerRef={routerRef} /> : null}
      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          // Dismissing the confirmation itself (Esc/outside-click) is the safe
          // choice: keep the form open, do not discard.
          if (!nextOpen) {
            onKeepEditing();
          }
        }}
      >
        {/* The heading is the whole question, so there is no description under
            it (Radix is told so) and no icon beside it. With only a heading and
            two buttons, the box is narrow, has no rule between the two, and the
            buttons share its width. */}
        <DialogContent
          aria-describedby={undefined}
          className="flex max-w-sm flex-col overflow-hidden"
        >
          <DialogHeader className="border-b-0 pb-0">
            <DialogTitle>Discard unsaved changes?</DialogTitle>
          </DialogHeader>
          <DialogForm
            className="flex min-h-0 flex-1 flex-col"
            onSubmit={(e) => e.preventDefault()}
          >
            <DialogStickyFooter className="mt-0 border-t-0 shadow-none sm:[&>button]:flex-1">
              <Button type="button" variant="outline" onClick={onKeepEditing}>
                Keep editing
              </Button>
              <Button
                type="button"
                variant="outline"
                className="text-destructive hover:text-destructive hover:bg-destructive/10"
                onClick={onDiscard}
              >
                Discard
              </Button>
            </DialogStickyFooter>
          </DialogForm>
        </DialogContent>
      </Dialog>
    </>
  );
}

// === Internal helpers

interface DialogLinkGuardEntry {
  isDirty: () => boolean;
  onRequestNavigate: (href: string) => void;
  closeImmediately: () => void;
}

const dialogLinkGuardStack: DialogLinkGuardEntry[] = [];
let detachDialogLinkListener: (() => void) | null = null;

function closeAllOpenDialogGuards() {
  for (const entry of [...dialogLinkGuardStack].reverse()) {
    entry.closeImmediately();
  }
}

function attachDialogLinkGuard(entry: DialogLinkGuardEntry): () => void {
  dialogLinkGuardStack.push(entry);
  if (!detachDialogLinkListener) {
    const handleClick = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const target = event.target;
      const anchor =
        target instanceof Element
          ? target.closest<HTMLAnchorElement>("a[href]")
          : null;
      if (
        !anchor ||
        anchor.target === "_blank" ||
        anchor.hasAttribute("download")
      ) {
        return;
      }
      let url: URL;
      try {
        url = new URL(anchor.href, window.location.href);
      } catch {
        return;
      }
      if (!isSameWindowOrigin(anchor)) return;
      if (
        url.pathname === window.location.pathname &&
        url.search === window.location.search
      ) {
        return;
      }

      for (let index = dialogLinkGuardStack.length - 1; index >= 0; index--) {
        const candidate = dialogLinkGuardStack[index];
        if (candidate?.isDirty()) {
          event.preventDefault();
          event.stopPropagation();
          candidate.onRequestNavigate(
            `${url.pathname}${url.search}${url.hash}`,
          );
          return;
        }
      }
    };
    document.addEventListener("click", handleClick, true);
    detachDialogLinkListener = () => {
      document.removeEventListener("click", handleClick, true);
    };
  }
  return () => {
    const index = dialogLinkGuardStack.indexOf(entry);
    if (index !== -1) dialogLinkGuardStack.splice(index, 1);
    if (dialogLinkGuardStack.length === 0) {
      detachDialogLinkListener?.();
      detachDialogLinkListener = null;
    }
  };
}

function OptionalRouterBridge({
  routerRef,
}: {
  routerRef: RefObject<AppRouterInstance | null>;
}) {
  const appRouter = useContext(AppRouterContext);
  const hasRouter =
    appRouter !== null || useRouter !== realNextNavigation.useRouter;
  return hasRouter ? <ActiveRouterBridge routerRef={routerRef} /> : null;
}

function ActiveRouterBridge({
  routerRef,
}: {
  routerRef: RefObject<AppRouterInstance | null>;
}) {
  const router = useRouter();
  useEffect(() => {
    routerRef.current = router;
    return () => {
      routerRef.current = null;
    };
  }, [router, routerRef]);
  return null;
}
