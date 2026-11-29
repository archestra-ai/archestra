export const SIDEBAR_COOKIE_NAME = "sidebar_state";

export function parseSidebarOpen(
  value: string | null | undefined,
): boolean | null {
  return value === "true" ? true : value === "false" ? false : null;
}

/** The saved sidebar choice, as `parseSidebarOpen` reads it. */
export function readSidebarOpenCookie(): string | null {
  const match = new RegExp(`(?:^|; )${SIDEBAR_COOKIE_NAME}=([^;]*)`).exec(
    document.cookie,
  );
  return match?.[1] ?? null;
}

export function rememberSidebarOpenCookie(open: boolean) {
  try {
    // Read back on the next page load (see readSidebarOpenCookie).
    // oxlint-disable-next-line unicorn/no-document-cookie -- non-sensitive layout preference
    document.cookie = `${SIDEBAR_COOKIE_NAME}=${open}; path=/; max-age=${60 * 60 * 24 * 7}; samesite=lax`;
  } catch {
    // The in-memory choice still works when browser storage is unavailable.
  }
}
