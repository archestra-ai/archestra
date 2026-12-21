import { archestraApiClient } from "@archestra/shared";
import { LocalSessionSchema } from "@archestra/shared/nocturne";

/**
 * The local app's sign-in. The `archestra` program opens the page as
 * `/?launch=<token>`; the launch token works once. The page trades it for a
 * session token, keeps that in this tab's session storage and sends it in
 * the `Authorization` header of every `/api` call. No cookie: a cookie for
 * 127.0.0.1 would go to every other server on this computer too.
 */

/** Where this tab keeps its session token. */
export const LOCAL_SESSION_STORAGE_KEY = "archestra.local.session";

/** Where the page trades its launch token for a session token. */
export const LOCAL_SESSION_URL = "/api/local/session";

/**
 * Signs this tab in: with the launch token in the address, which it then
 * removes, or with the session this tab already has. False when it has
 * neither, or the launch token was refused and no session is kept.
 */
export async function startLocalSession(): Promise<boolean> {
  const url = new URL(window.location.href);
  const launch = url.searchParams.get("launch");
  if (launch) {
    url.searchParams.delete("launch");
    // Out of the address bar and the history: it is spent either way.
    window.history.replaceState(
      window.history.state,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
    const token = await tradeLaunchToken(launch);
    if (token) sessionStorage.setItem(LOCAL_SESSION_STORAGE_KEY, token);
  }
  const token = sessionStorage.getItem(LOCAL_SESSION_STORAGE_KEY);
  if (!token) return false;
  archestraApiClient.setConfig({
    credentials: "omit",
    headers: { Authorization: `Bearer ${token}` },
  });
  return true;
}

/** Forgets this tab's session, after the server refused it. */
export function endLocalSession() {
  sessionStorage.removeItem(LOCAL_SESSION_STORAGE_KEY);
  archestraApiClient.setConfig({ headers: { Authorization: null } });
}

// === Internal helpers

async function tradeLaunchToken(launch: string): Promise<string | null> {
  try {
    const response = await fetch(LOCAL_SESSION_URL, {
      method: "POST",
      credentials: "omit",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ launch }),
    });
    if (!response.ok) return null;
    const parsed = LocalSessionSchema.safeParse(await response.json());
    return parsed.success ? parsed.data.token : null;
  } catch {
    // The server is gone: the page says how to open it again.
    return null;
  }
}
