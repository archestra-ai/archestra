"use client";

import { createContext, type ReactNode, useContext } from "react";

/**
 * Whether the page runs in the local app: the `archestra` program serving the
 * Nocturne pages on a person's own computer (`src/local`), with no sign-in,
 * no organization and one person. Off in the app; only the local entry turns
 * it on.
 */
const LocalModeContext = createContext(false);

export function LocalModeProvider({ children }: { children: ReactNode }) {
  return (
    <LocalModeContext.Provider value={true}>
      {children}
    </LocalModeContext.Provider>
  );
}

export function useLocalMode(): boolean {
  return useContext(LocalModeContext);
}
