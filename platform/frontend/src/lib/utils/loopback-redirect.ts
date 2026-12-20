/**
 * Hands an answered sign-in back to the `archestra` program that asked for
 * it. The decision's answer carries `redirectTo`: the address the program
 * listens on, on this computer (`http://127.0.0.1:<port>/...` or
 * `http://[::1]:<port>/...`), with the result in its query. A whole-page
 * navigation reaches it where a request from the page would be blocked.
 *
 * Anything that is not such an address is ignored: the server only accepts
 * loopback addresses, and the page never sends the reader elsewhere.
 * True when the page navigates.
 */
export function followLoopbackRedirect(
  redirectTo: string | null | undefined,
): boolean {
  if (!redirectTo || !isLoopbackRedirect(redirectTo)) return false;
  window.location.assign(redirectTo);
  return true;
}

export function isLoopbackRedirect(redirectTo: string): boolean {
  let url: URL;
  try {
    url = new URL(redirectTo);
  } catch {
    return false;
  }
  return (
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "[::1]") &&
    url.port !== "" &&
    url.username === "" &&
    url.password === ""
  );
}
