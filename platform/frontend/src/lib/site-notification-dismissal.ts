/**
 * Which site notifications this browser has dismissed. The choice lives in
 * `localStorage`, so the bar reads it as it renders.
 */

const STORAGE_PREFIX = "site-notification-dismissed:";
/** Stored for a dismissal with no end; a timed one stores when it ends. */
const FOREVER = "true";

/**
 * The id a dismissal is remembered under: a hash of everything the reader
 * sees (text, tone, link), so an announcement the admin changes in any of
 * them shows again.
 */
export function siteAnnouncementId(announcement: {
  content: string;
  tone: string;
  link?: { text: string; url: string } | null;
}): string {
  const key = JSON.stringify([
    announcement.content,
    announcement.tone,
    announcement.link?.text ?? null,
    announcement.link?.url ?? null,
  ]);
  return `announcement-${hash(key)}`;
}

export function isSiteNotificationDismissed(notificationId: string): boolean {
  const now = Date.now();
  if ((pageDismissals.get(notificationId) ?? 0) > now) return true;
  try {
    const stored = localStorage.getItem(storageKey(notificationId));
    return stored === FOREVER || Number(stored) > now;
  } catch {
    return false;
  }
}

/** Dismisses for good, or for `durationMs` when given. */
export function dismissSiteNotification(
  notificationId: string,
  durationMs?: number,
): void {
  const until =
    durationMs === undefined
      ? Number.POSITIVE_INFINITY
      : Date.now() + durationMs;
  // Remembered for this page too, so the bar hides even when storage is
  // blocked.
  pageDismissals.set(notificationId, until);
  try {
    localStorage.setItem(
      storageKey(notificationId),
      durationMs === undefined ? FOREVER : String(until),
    );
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

function hash(value: string) {
  let result = 5381;
  for (let i = 0; i < value.length; i++) {
    result = ((result << 5) + result + value.charCodeAt(i)) >>> 0;
  }
  return result.toString(36);
}

function storageKey(notificationId: string) {
  return `${STORAGE_PREFIX}${notificationId}`;
}

const listeners = new Set<() => void>();
/** When each dismissal made on this page ends. */
const pageDismissals = new Map<string, number>();
