import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** A tab: its events, its session storage and its reload. */
function makeTab() {
  const events = new EventTarget();
  const storage = new Map<string, string>();
  const reload = vi.fn();
  const tab = Object.assign(events, {
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    location: { reload },
  });
  const fire = (type: string) => tab.dispatchEvent(new Event(type));
  return { tab: tab as unknown as Window, reload, fire };
}

async function installOn(tab: Window) {
  vi.resetModules();
  const { staleBuildReload } = await import("./stale-build-reload");
  staleBuildReload.install(tab);
}

describe("staleBuildReload", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reloads a live tab whose page code failed to load, once per minute", async () => {
    const { tab, reload, fire } = makeTab();
    await installOn(tab);

    fire("vite:preloadError");
    expect(reload).toHaveBeenCalledTimes(1);

    fire("vite:preloadError");
    expect(reload).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60_000);
    fire("vite:preloadError");
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("does not reload a tab that is navigating away, so the navigation goes through", async () => {
    const { tab, reload, fire } = makeTab();
    await installOn(tab);

    // Firefox cancels the leaving document's in-flight loads.
    fire("beforeunload");
    fire("vite:preloadError");
    fire("pagehide");
    fire("vite:preloadError");

    expect(reload).not.toHaveBeenCalled();
  });

  it("reloads again once a beforeunload that never left has passed", async () => {
    const { tab, reload, fire } = makeTab();
    await installOn(tab);

    // A download link fires beforeunload and the page stays.
    fire("beforeunload");
    vi.advanceTimersByTime(5_000);
    fire("vite:preloadError");

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads a page restored from the back-forward cache", async () => {
    const { tab, reload, fire } = makeTab();
    await installOn(tab);

    fire("beforeunload");
    fire("pagehide");
    fire("pageshow");
    fire("vite:preloadError");

    expect(reload).toHaveBeenCalledTimes(1);
  });
});
