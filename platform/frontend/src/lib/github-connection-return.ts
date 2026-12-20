export function rememberGitHubConnectionReturn(
  state: string,
  returnTo: string,
) {
  try {
    window.sessionStorage.setItem(
      `${storagePrefix}${state}`,
      validatedDestination(returnTo),
    );
  } catch {
    // Sign-in still works when browser storage is unavailable.
  }
}

export function consumeGitHubConnectionReturn(state: string | null) {
  if (!state) return personalCredentials;
  try {
    const key = `${storagePrefix}${state}`;
    const destination = window.sessionStorage.getItem(key);
    window.sessionStorage.removeItem(key);
    return validatedDestination(destination);
  } catch {
    return personalCredentials;
  }
}

const personalCredentials = "/account/credentials";
const accountPath = "/account";
const organizationCredentials = "/settings/credentials";
const storagePrefix = "github-connection-return:";

function validatedDestination(destination: string | null): string {
  if (!destination?.startsWith("/")) return personalCredentials;
  try {
    const url = new URL(destination, window.location.origin);
    if (url.origin !== window.location.origin) return personalCredentials;
    // Credentials used to be a section of `/account`, so a connect started
    // before it moved to its own tab recorded that page. Send it to the tab.
    if (url.pathname === accountPath)
      return `${personalCredentials}${url.search}`;
    if (
      url.pathname === personalCredentials ||
      url.pathname === organizationCredentials ||
      /^\/agents\/[a-zA-Z0-9-]+$/.test(url.pathname) ||
      url.pathname === "/chat" ||
      url.pathname.startsWith("/chat/")
    )
      return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    // Unknown or malformed destinations fall back to personal credentials.
  }
  return personalCredentials;
}

/**
 * A GitHub sign-in that runs in a popup, so the page that started it keeps
 * its unsaved edits. The popup's callback finds the flag by the sign-in's
 * state (in localStorage, which the popup shares with its opener) and reports
 * back on {@link GITHUB_CONNECTION_CHANNEL} instead of navigating.
 */
export const GITHUB_CONNECTION_CHANNEL = "archestra:github-connection";

export function rememberGitHubConnectionPopup(state: string) {
  try {
    window.localStorage.setItem(`${popupPrefix}${state}`, "1");
  } catch {
    // Without storage the popup falls back to the full-page return.
  }
}

/** True once, for a sign-in started in a popup. */
export function consumeGitHubConnectionPopup(state: string | null): boolean {
  if (!state) return false;
  try {
    const key = `${popupPrefix}${state}`;
    const popup = window.localStorage.getItem(key) === "1";
    window.localStorage.removeItem(key);
    return popup;
  } catch {
    return false;
  }
}

const popupPrefix = "github-connection-popup:";
