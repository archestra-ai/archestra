import { isSameWindowOrigin } from "@/lib/utils/origin";

/**
 * One place that knows a page holds unsaved edits, so that every way of
 * leaving it asks first, whoever starts the navigation.
 *
 * A page with unsaved edits activates a guard (`usePageUnsavedChangesGuard`).
 * While it is active:
 *
 * - `router.push` and `router.replace` from anywhere in the app (the settings
 *   section list on a narrow screen, a keyboard shortcut, the search palette)
 *   reach {@link NavigationGuardStore.request} through `useRouter()` in
 *   `next/navigation`;
 * - the browser's Back and Forward buttons are watched here;
 * - link clicks are caught by `useGuardedInAppNavigation`, and a reload or a
 *   closed tab by the browser's own prompt (`useBeforeUnloadWhileDirty`).
 *
 * A navigation that keeps the form on screen is never asked about: the same
 * pathname with another query string, or a sub-page the guard names in
 * `keepsEdits`.
 */
export interface NavigationGuard {
  /** Destinations that do not lose the edits, beside the page itself. */
  keepsEdits?: (pathname: string) => boolean;
  /**
   * Raise the "Discard unsaved changes?" question. Call `proceed` when the
   * person chooses to discard; call `onCancel` (if given) when they keep
   * editing.
   */
  ask: (proceed: () => void, onCancel?: () => void) => void;
}

class NavigationGuardStore {
  /** Every page that holds unsaved edits right now; the newest one answers. */
  private guards: NavigationGuard[] = [];
  private unguardedDepth = 0;
  private suppressedUnloadCount = 0;
  private idleListeners = new Set<() => void>();
  private stopWatchingHistory: (() => void) | null = null;

  private get guard(): NavigationGuard | null {
    return this.guards.at(-1) ?? null;
  }

  hasActiveGuard(): boolean {
    return this.guards.length > 0;
  }

  /** Guard the page from now until the returned function is called. */
  activate(guard: NavigationGuard): () => void {
    this.guards.push(guard);
    this.stopWatchingHistory ??= this.watchHistory();
    return () => {
      this.guards = this.guards.filter((active) => active !== guard);
      if (this.guards.length > 0) return;
      this.stopWatchingHistory?.();
      this.stopWatchingHistory = null;
      const listeners = [...this.idleListeners];
      this.idleListeners.clear();
      for (const listener of listeners) {
        listener();
      }
    };
  }

  /**
   * Go to `href` by running `proceed`: at once when nothing would be lost,
   * otherwise only after the person agrees to discard their edits.
   */
  request(href: string, proceed: () => void, onCancel?: () => void): void {
    const guard = this.guard;
    if (!guard || this.unguardedDepth > 0) {
      proceed();
      return;
    }
    let destination: URL;
    try {
      destination = new URL(href, window.location.href);
    } catch {
      proceed();
      return;
    }
    if (
      // Leaving the app is a page unload: the browser's own prompt covers it.
      !isSameWindowOrigin(destination) ||
      destination.pathname === window.location.pathname ||
      guard.keepsEdits?.(destination.pathname)
    ) {
      proceed();
      return;
    }
    guard.ask(() => this.runUnguarded(proceed), onCancel);
  }

  /**
   * Confirm a full-document reload (such as an impersonation session switch)
   * before mutating server state. Unlike `request`, a full reload always
   * replaces the document regardless of the current pathname or shared layout.
   */
  confirmReload(proceed: () => void, onCancel?: () => void): void {
    const guard = this.guard;
    if (!guard || this.unguardedDepth > 0) {
      proceed();
      return;
    }
    guard.ask(() => this.runUnguarded(proceed), onCancel);
  }

  /**
   * Suppresses `useBeforeUnloadWhileDirty` for an intentional reload whose
   * dirty-page exit has already been confirmed (or initiated by session expiry),
   * until the returned release callback is invoked.
   */
  suppressBeforeUnload(): () => void {
    this.suppressedUnloadCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.suppressedUnloadCount = Math.max(0, this.suppressedUnloadCount - 1);
    };
  }

  isBeforeUnloadSuppressed(): boolean {
    return this.suppressedUnloadCount > 0;
  }

  /**
   * Runs `listener` once no active page guard remains (immediately if none is
   * active). Returns an unsubscribe callback.
   */
  onIdle(listener: () => void): () => void {
    if (this.guards.length === 0) {
      listener();
      return () => {};
    }
    this.idleListeners.add(listener);
    return () => {
      this.idleListeners.delete(listener);
    };
  }

  /**
   * For a navigation the page itself decided on, such as leaving after a
   * save: the edits are already dealt with, so nobody is asked.
   */
  runUnguarded(navigate: () => void): void {
    this.unguardedDepth += 1;
    try {
      navigate();
    } finally {
      this.unguardedDepth -= 1;
    }
  }

  /** Back and Forward, for as long as a page holds unsaved edits. */
  private watchHistory(): () => void {
    return window.navigation
      ? this.cancelTraversals(window.navigation)
      : this.holdHistoryEntry();
  }

  /**
   * With the Navigation API (Chrome and Edge, Firefox from 147, Safari from
   * 26.2) a traversal announces itself before anything changes and can be
   * cancelled: the page stays as it is, the question is asked, and "Discard
   * changes" takes the same step again.
   *
   * `popstate` would come too late here: the router renders the other entry
   * inside its own `popstate` listener, which runs first, and the form is
   * unmounted by the time a second listener hears of it.
   *
   * A browser refuses to cancel a second traversal in a row with nothing
   * done on the page in between, so that nobody can be trapped; that step
   * then goes through.
   */
  private cancelTraversals(navigation: Navigation): () => void {
    // Set while the step taken on "Discard changes" is under way, so that it
    // is not taken for a new press of the button.
    let leaving = false;
    const onNavigate = (event: NavigateEvent) => {
      if (
        event.navigationType !== "traverse" ||
        !event.destination.sameDocument
      ) {
        return;
      }
      if (leaving) {
        leaving = false;
        return;
      }
      const guard = this.guard;
      if (!guard || this.unguardedDepth > 0 || !event.cancelable) return;
      const { pathname } = new URL(event.destination.url);
      if (
        pathname === window.location.pathname ||
        guard.keepsEdits?.(pathname)
      ) {
        return;
      }
      event.preventDefault();
      const destinationKey = event.destination.key;
      guard.ask(() => {
        leaving = true;
        void navigation.traverseTo(destinationKey).committed?.catch(() => {
          leaving = false;
        });
      });
    };
    navigation.addEventListener("navigate", onNavigate);
    return () => navigation.removeEventListener("navigate", onNavigate);
  }

  /**
   * Without the Navigation API nothing can stop a traversal, and by the time
   * `popstate` reports one the router has rendered the other entry. So the
   * page is given a second history entry with the same address, and the
   * person works on that one. Back then lands on the first entry: the same
   * page, nothing to render, the form untouched. From there the question is
   * asked, and "Discard changes" takes the step Back was meant to take.
   *
   * The second entry is put back at once, before the answer, so a second
   * press of Back is caught the same way. It is the last entry in the tab's
   * history, so there is no Forward to guard. When the edits are saved or
   * reverted the page steps off it again and Back leaves as usual.
   */
  private holdHistoryEntry(): () => void {
    const id = `${Date.now()}-${Math.random()}`;
    const pageState: unknown = window.history.state;
    const entryState = (key: string) => ({
      ...(typeof pageState === "object" ? pageState : null),
      [key]: id,
    });
    const stepOntoSecondEntry = () =>
      window.history.pushState(entryState(SECOND_ENTRY_KEY), "");
    window.history.replaceState(entryState(FIRST_ENTRY_KEY), "");
    stepOntoSecondEntry();

    const onPopState = () => {
      if (readEntryMark(FIRST_ENTRY_KEY) !== id) return;
      stepOntoSecondEntry();
      if (this.unguardedDepth > 0) return;
      // Past both entries of this page, to where Back was going.
      this.guard?.ask(() => window.history.go(-2));
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
      if (readEntryMark(SECOND_ENTRY_KEY) === id) window.history.back();
    };
  }
}

/**
 * Marks, in `history.state`, of the two entries a guarded page has in a
 * browser without the Navigation API. The value names the guard, so a mark
 * left behind by an earlier one is not taken for the current one.
 */
const FIRST_ENTRY_KEY = "__unsavedEditsFirstEntry";
const SECOND_ENTRY_KEY = "__unsavedEditsSecondEntry";

function readEntryMark(key: string): unknown {
  const state: unknown = window.history.state;
  return typeof state === "object" && state !== null
    ? (state as Record<string, unknown>)[key]
    : undefined;
}

export const navigationGuard = new NavigationGuardStore();
