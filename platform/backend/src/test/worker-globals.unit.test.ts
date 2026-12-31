import { expect, test, vi } from "vitest";
import "./worker-globals";

// Simulates what a shared worker does between files: the previous file leaves
// state behind, then the next file's setup runs. The import above captures the
// baseline before the test creates the previous file's state.

test("the next file starts with the worker's original timers and fetch", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalFetch = globalThis.fetch;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) =>
    originalSetTimeout(...args)) as typeof setTimeout;
  globalThis.fetch = (() =>
    Promise.reject(new Error("stale interceptor"))) as typeof fetch;
  try {
    vi.resetModules();
    await import("./worker-globals");
    expect(globalThis.setTimeout).toBe(originalSetTimeout);
    expect(globalThis.fetch).toBe(originalFetch);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.fetch = originalFetch;
  }
});
