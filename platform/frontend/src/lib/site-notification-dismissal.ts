/**
 * Which site notifications this browser has dismissed. The choice lives in
 * `localStorage`, so the bar reads it as it renders.
 */

const STORAGE_PREFIX = "site-notification-dismissed:";

export function isSiteNotificationDismissed(notificationId: string): boolean {
  if (pageDismissals.has(notificationId)) return true;
  try {
    return localStorage.getItem(storageKey(notificationId)) === "true";
  } catch {
    return false;
  }
}

export function dismissSiteNotification(notificationId: string): void {
  // Remembered for this page too, so the bar hides even when storage is
  // blocked.
  pageDismissals.add(notificationId);
  try {
    localStorage.setItem(storageKey(notificationId), "true");
  } catch {
    // Storage blocked: the dismissal lasts until the page reloads.
  }
  for (const listener of listeners) listener();
}

/**
 * Subscribe to dismissals made on this page or in another tab, for
 * `useSyncExternalStore`.
 */
export function subscribeToSiteNotificationDismissals(
  listener: () => void,
): () => void {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

// ===

function storageKey(notificationId: string) {
  return `${STORAGE_PREFIX}${notificationId}`;
}

const listeners = new Set<() => void>();
const pageDismissals = new Set<string>();
