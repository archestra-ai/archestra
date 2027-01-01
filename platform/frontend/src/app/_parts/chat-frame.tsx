import { type ReactNode, useEffect } from "react";

/**
 * Chat as a page like any other: it keeps the colours of the pages around it,
 * which the `/next` layout sets only for its own.
 */
export function ChatFrame({ children }: { children: ReactNode }) {
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add("kit-palette");
    return () => root.classList.remove("kit-palette");
  }, []);
  return children;
}
