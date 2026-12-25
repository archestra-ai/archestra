/**
 * Which site notifications this browser has dismissed. The choice lives in
 * `localStorage`, so the bar reads it as it renders.
 */

const STORAGE_PREFIX = "site-notification-dismissed:";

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
const pageDismissals = new Set<string>();
