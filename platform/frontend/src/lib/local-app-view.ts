import { useSyncExternalStore } from "react";

const STORAGE_KEY = "archestra-local-app-view";

/**
 * Shows this app the way the local app looks: what a person gets when they run
 * Archestra on their own computer from the tray. Only the look: the data stays
 * this server's. Remembered by the browser; only in the new design.
 */
class LocalAppView {
  private on = readStored();
  private listeners = new Set<() => void>();

  set(on: boolean) {
    this.on = on;
    try {
      if (on) window.localStorage.setItem(STORAGE_KEY, "1");
      else window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Storage blocked: the choice holds until the next page load.
    }
    for (const listener of this.listeners) listener();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = () => this.on;
}

export const localAppView = new LocalAppView();

export function useLocalAppView(): boolean {
  return useSyncExternalStore(
    localAppView.subscribe,
    localAppView.snapshot,
    () => false,
  );
}

// === Internal helpers

function readStored(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}
