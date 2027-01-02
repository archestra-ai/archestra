/**
 * The sidebar's three lists: the product's pages, and two that open over them
 * and lead back: chat with its history, and the workspace settings pages. The
 * URL decides which one is shown, so a direct link opens the right list; a
 * page that belongs to none (Personal settings, say) keeps the last one.
 */
export type SidebarArea = "main" | "chat" | "settings";

export function areaForPath(
  pathname: string,
  searchParams?: URLSearchParams,
): SidebarArea | null {
  if (matchesAny(pathname, SETTINGS_PREFIXES)) return "settings";
  // Dreamer's settings are a tab of its page.
  if (pathname === "/nocturne" && searchParams?.get("tab") === "settings") {
    return "settings";
  }
  if (matchesAny(pathname, CHAT_PREFIXES)) return "chat";
  if (matchesAny(pathname, MAIN_PREFIXES)) return "main";
  return null;
}

/** Chat's tabs that list projects and apps. */
export function isChatList(pathname: string): boolean {
  return pathname === "/projects" || pathname === "/apps";
}

/**
 * The list to show on a page: a record opened from a registry stays in
 * All settings, where its way back leads.
 */
export function sidebarAreaFor(params: {
  pathname: string;
  searchParams?: URLSearchParams;
  last: SidebarArea | null;
}): SidebarArea | null {
  const { pathname, searchParams, last } = params;
  const isRecord = RECORD_PREFIXES.some((prefix) =>
    pathname.startsWith(prefix),
  );
  return isRecord && last === "settings"
    ? "settings"
    : areaForPath(pathname, searchParams);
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

  /** The page chat was opened over, whichever list it belongs to. */
  pageUnderChat(): string | null {
    return this.read().underChat ?? null;
  }

  rememberPageUnderChat(href: string) {
    const state = this.read();
    state.underChat = href;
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
> & { last?: SidebarArea; underChat?: string };

const STORAGE_KEY = "archestra-sidebar-lists";

const SETTINGS_PREFIXES = [
  "/settings",
  "/registries",
  "/knowledge",
  "/logs",
  "/audit",
  "/llm/logs",
  "/mcp/logs",
  "/consults",
  "/usage",
  "/openappa",
];

const CHAT_PREFIXES = ["/chat", "/projects", "/apps", "/rooms"];

const MAIN_PREFIXES = [
  "/my-ai",
  "/connection",
  "/hand-offs",
  "/recurrent-tasks",
  "/token-saving",
  "/studio",
  "/agents",
  "/a2a",
  "/skills",
  "/plugins",
  "/mcp",
  "/guardrails",
  "/llm",
  "/nocturne",
];

/** Pages of one record, opened from My assets and from a registry alike. */
const RECORD_PREFIXES = ["/agents/", "/a2a/", "/skills/", "/mcp/registry/"];

function matchesAny(pathname: string, prefixes: string[]) {
  return prefixes.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}
