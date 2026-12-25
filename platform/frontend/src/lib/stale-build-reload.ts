const RELOAD_AT_KEY = "archestra-preload-reload-at";
const RELOAD_INTERVAL_MS = 60_000;
/**
 * How long after `beforeunload` a failed load still counts as the page
 * leaving. A download link fires `beforeunload` without leaving, so the
 * signal cannot last for the rest of the tab's life.
 */
const LEAVING_WINDOW_MS = 5_000;

/**
 * Reloads a tab whose page code is gone from the server.
 *
 * A tab left open across a deployment asks for page code the new release no
 * longer has under that name. The backend keeps the previous release's files,
 * so this fires only for a tab more than one release old: reload it.
 * Once per while: a file that keeps failing (a proxy that blocks it) must
 * not reload the tab forever, and the page's error screen shows instead.
 *
 * A page that is already leaving is not reloaded. Firefox cancels the
 * document's in-flight loads when a navigation starts, so code fetched on
 * idle fails to load then; reloading would cancel the navigation the user
 * asked for and keep them on the page they left.
 */
class StaleBuildReload {
  private leavingAt: number | null = null;
  private left = false;

  install(target: Window = window): void {
    target.addEventListener("beforeunload", () => {
      this.leavingAt = Date.now();
    });
    target.addEventListener("pagehide", () => {
      this.left = true;
    });
    // Back in the tab from the back-forward cache: the page is live again.
    target.addEventListener("pageshow", () => {
      this.left = false;
      this.leavingAt = null;
    });
    target.addEventListener("vite:preloadError", () => {
      if (this.isLeaving()) return;
      this.reloadOncePerWhile(target);
    });
  }

  private isLeaving(): boolean {
    if (this.left) return true;
    return (
      this.leavingAt !== null && Date.now() - this.leavingAt < LEAVING_WINDOW_MS
    );
  }

  private reloadOncePerWhile(target: Window): void {
    const now = Date.now();
    try {
      const last = Number(target.sessionStorage.getItem(RELOAD_AT_KEY));
      if (now - last < RELOAD_INTERVAL_MS) return;
      target.sessionStorage.setItem(RELOAD_AT_KEY, String(now));
    } catch {
      // Storage blocked: no way to tell a first failure from a repeat.
      return;
    }
    target.location.reload();
  }
}

export const staleBuildReload = new StaleBuildReload();
