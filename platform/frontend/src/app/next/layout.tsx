"use client";

import { useEffect } from "react";

/**
 * Pages under /next use the kit's colour system (components/kit/palette.css).
 * It is set on `html`, not a wrapper, so menus, popovers and dialogs that
 * portal to `body` pick it up too.
 */
export default function NextLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add("kit-palette");
    return () => root.classList.remove("kit-palette");
  }, []);
  return children;
}
