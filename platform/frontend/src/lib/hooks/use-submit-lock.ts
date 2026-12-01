"use client";

import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * Keeps a submit action (Save, Delete, Confirm) from running twice.
 *
 * Disabling the button from a mutation's `isPending` is not enough on its own:
 * that flag reaches React one timer tick after the request starts, and the
 * browser handles a second click that is already queued before it runs timers.
 * A double-click then sends the request twice: two toasts, or a delete that
 * succeeds and then fails with "not found".
 *
 * The returned function takes the lock in the click itself and ignores every
 * call until the action is over:
 *
 * - an action that returns a promise holds the lock until the promise settles;
 * - an action that returns nothing (it calls `mutate`) holds it while
 *   `isPending` is true. The lock waits one tick first, so the flag of a
 *   request the action just started has arrived by the time it looks.
 *
 * Pass the same `isPending` the button is disabled from. An action that
 * throws at once throws through to the caller. One whose promise rejects
 * frees the lock like one that resolves; saying what went wrong is the
 * action's own job (the query layer shows API errors), so the rejection ends
 * here instead of surfacing as an uncaught error in the console.
 */
export function useSubmitLock(
  isPending: boolean,
): (action: () => unknown) => void {
  const inFlightRef = useRef(false);
  const pendingRef = useRef(isPending);
  useLayoutEffect(() => {
    pendingRef.current = isPending;
  }, [isPending]);

  return useCallback((action) => {
    if (inFlightRef.current || pendingRef.current) return;
    inFlightRef.current = true;
    const release = () => {
      setTimeout(() => {
        inFlightRef.current = false;
      }, 0);
    };
    let result: unknown;
    try {
      result = action();
    } catch (error) {
      release();
      throw error;
    }
    void Promise.resolve(result).then(release, release);
  }, []);
}
