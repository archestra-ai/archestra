"use client";

import type { ReactNode } from "react";
import { LocalModeProvider } from "@/lib/local-mode.context";
import { usePathname } from "@/lib/navigation";
import { sidebarPathname } from "@/lib/next-pages";
import { lazyComponent } from "@/lib/utils/preloadable-lazy";
import { LocalSidebar } from "@/local/local-sidebar";
import { localNavGroups } from "./main-nav";
import { PlaceholderPage } from "./placeholder-page";
import { SidebarUserRow } from "./sidebar-shared";

/** The local app's sidebar, with the user row: its menu is the way back. */
export function LocalAppViewSidebar() {
  return <LocalSidebar foot={<SidebarUserRow />} />;
}

/**
 * The page as the local app has it: its own Nocturne, and a placeholder for
 * its other rows. Any other page, such as Personal settings, stays as it is.
 */
export function LocalAppViewPage({ children }: { children: ReactNode }) {
  const pathname = sidebarPathname(usePathname());
  if (pathname === "/nocturne")
    return (
      <LocalModeProvider>
        <NocturnePage />
      </LocalModeProvider>
    );
  const row = localNavGroups
    .flatMap((group) => group.items)
    .find((item) => item.url !== "/nocturne" && item.url === pathname);
  return row ? <PlaceholderPage title={row.title} icon={row.icon} /> : children;
}

// === Internal helpers

const NocturnePage = lazyComponent(() =>
  import("@/app/nocturne/page.client").then((m) => m.default),
);
