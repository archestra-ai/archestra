/**
 * The sidebar's three areas: chat, Studio and workspace Settings. The URL
 * decides which one is shown, so a direct link opens the right list; a page
 * that belongs to none (Personal settings, say) keeps the last area.
 */
export type SidebarArea = "chat" | "studio" | "settings";

export function areaForPath(pathname: string): SidebarArea | null {
  if (matchesAny(pathname, SETTINGS_PREFIXES)) return "settings";
  if (matchesAny(pathname, CHAT_PREFIXES)) return "chat";
  if (matchesAny(pathname, STUDIO_PREFIXES)) return "studio";
  return null;
}

/**
 * Remembers each area's last page and the scroll position of its list, so
 * switching back to an area returns to where the reader left it. Kept for the
 * browser tab (sessionStorage): a new tab starts at each area's first page.
 */
export class SidebarAreaMemory {
  constructor(private readonly storage: Pick<Storage, "getItem" | "setItem">) {}

  lastPage(area: SidebarArea): string | null {
    return this.read()[area]?.page ?? null;
  }

  rememberPage(area: SidebarArea, href: string) {
    const state = this.read();
    state[area] = { ...state[area], page: href };
    this.write(state);
  }

  scrollTop(area: SidebarArea): number {
    return this.read()[area]?.scrollTop ?? 0;
  }

  rememberScroll(area: SidebarArea, scrollTop: number) {
    const state = this.read();
    state[area] = { ...state[area], scrollTop };
    this.write(state);
  }

  /** The area last shown, for a page that belongs to none. */
  lastArea(): SidebarArea | null {
    return this.read().last ?? null;
  }

  rememberArea(area: SidebarArea) {
    const state = this.read();
    if (state.last === area) return;
    state.last = area;
    this.write(state);
  }

  private read(): MemoryState {
    try {
      const raw = this.storage.getItem(STORAGE_KEY);
      return raw ? (JSON.parse(raw) as MemoryState) : {};
    } catch {
      return {};
    }
  }

  private write(state: MemoryState) {
    try {
      this.storage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Storage full or blocked: the sidebar still works, it just forgets.
    }
  }
}

// === Internal helpers

type MemoryState = Partial<
  Record<SidebarArea, { page?: string; scrollTop?: number }>
> & { last?: SidebarArea };

const STORAGE_KEY = "archestra-sidebar-areas";

const SETTINGS_PREFIXES = ["/settings"];

const CHAT_PREFIXES = ["/chat", "/projects", "/apps", "/rooms", "/connection"];

const STUDIO_PREFIXES = [
  "/agents",
  "/a2a",
  "/skills",
  "/plugins",
  "/mcp",
  "/openappa",
  "/llm",
  "/logs",
  "/knowledge",
  "/audit",
  "/usage",
  "/consults",
  "/dreamer",
];

function matchesAny(pathname: string, prefixes: string[]) {
  return prefixes.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}
