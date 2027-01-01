import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  UNSAFE_LocationContext as LocationContext,
  UNSAFE_RouteContext as RouteContext,
} from "react-router";
import { useIsMobile } from "@/lib/hooks/use-mobile";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { nextPages, sidebarPathname } from "@/lib/next-pages";
import { areaForPath } from "./sidebar-areas";

/**
 * Where chat opens. In the first three the page the reader was on stays
 * mounted, with its filters and scroll position, and chat is drawn with it:
 *
 * - `slide`: over the page, from the right.
 * - `beside`: next to the page; both can be used.
 * - `window`: a small window in the corner; both can be used.
 * - `page`: an ordinary page, in the page's place.
 *
 * The sidebar keeps its list in all four.
 */
export type ChatPlacement = "slide" | "beside" | "window" | "page";

export const CHAT_PLACEMENTS: { value: ChatPlacement; label: string }[] = [
  { value: "slide", label: "Slide" },
  { value: "beside", label: "Beside" },
  { value: "window", label: "Window" },
  { value: "page", label: "Page" },
];

interface ChatPlacementState {
  /** Null where chat has the whole app: the old design, and phones. */
  placement: ChatPlacement | null;
  setPlacement: (placement: ChatPlacement) => void;
  /** Whether chat is on screen, in any placement. */
  open: boolean;
  /** Where the Chat row leads: the chat that is open, or a new one. */
  chatHref: string;
  close: () => void;
  /** The route rows about chat belong to: the open chat's, or the page's. */
  chatRoute: HeldRoute | null;
  /** The chat drawn with the page; null when there is none. */
  pane: { route: HeldRoute; closing: boolean; activate: () => void } | null;
}

/**
 * Splits the current route in two: the page, which `children` see as the
 * route, and the chat drawn with it, which `ChatPane` renders. The URL names
 * the one used last; the other keeps the route it had.
 */
export function ChatPlacementProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const isMobile = useIsMobile();
  const stored = useSyncExternalStore(subscribe, readPlacement);
  const placement = nextPages.isOldDesign || isMobile ? null : stored;
  const withPage = placement !== null && placement !== "page";

  const live = useLiveRoute();
  const onChat = isChatPath(live.pathname);
  const page = useHeldRoute(live, isPageUnderChat(live.pathname));
  const chat = useHeldRoute(live, onChat);

  // A chat beside the page or in the window stays when the reader goes to
  // another page; one over the page closes.
  const [kept, setKept] = useState(false);
  const [closing, setClosing] = useState(false);
  const chatOverPage = withPage && onChat && page !== null;
  const wasOverPage = useRef(false);
  useEffect(() => {
    if (chatOverPage) {
      wasOverPage.current = true;
      setKept(true);
      setClosing(false);
      return;
    }
    if (!wasOverPage.current) return;
    if (placement === "slide" || placement === "page" || placement === null) {
      wasOverPage.current = false;
      setKept(false);
      if (placement === "slide") setClosing(true);
    }
  }, [chatOverPage, placement]);
  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(() => setClosing(false), CLOSE_MS);
    return () => clearTimeout(timer);
  }, [closing]);

  // Chat in the page's place keeps the colours of the pages around it, which
  // the `/next` layout sets only for its own.
  const chatAsPage = placement !== null && onChat && !chatOverPage;
  useEffect(() => {
    if (!chatAsPage) return;
    const root = document.documentElement;
    root.classList.add("kit-palette");
    return () => root.classList.remove("kit-palette");
  }, [chatAsPage]);

  const pageHref = page?.href ?? "/";
  const chatHref = chat?.href ?? NEW_CHAT;
  const close = useCallback(() => {
    wasOverPage.current = false;
    setKept(false);
    setClosing(true);
    if (onChat) router.push(pageHref, { scroll: false });
  }, [onChat, pageHref, router]);
  const setPlacement = useCallback(
    (next: ChatPlacement) => {
      writePlacement(next);
      if (!onChat) router.push(chatHref, { scroll: false });
    },
    [onChat, chatHref, router],
  );
  const activate = useCallback(() => {
    if (!onChat) router.replace(chatHref, { scroll: false });
  }, [onChat, chatHref, router]);

  const showPane =
    withPage &&
    chat !== null &&
    (chatOverPage || (!onChat && (kept || closing)));
  const pane = useMemo(
    () =>
      showPane && chat
        ? { route: chat, closing: closing && !chatOverPage, activate }
        : null,
    [showPane, chat, closing, chatOverPage, activate],
  );
  const value = useMemo(
    () => ({
      placement,
      setPlacement,
      open: onChat || (pane !== null && !pane.closing),
      chatHref: pane ? chatHref : NEW_CHAT,
      close,
      chatRoute: pane?.route ?? live,
      pane,
    }),
    [placement, setPlacement, onChat, pane, chatHref, close, live],
  );
  const shown = chatOverPage && page ? page : live;
  return (
    <ChatPlacementContext.Provider value={value}>
      <RouteScope route={shown}>
        {/* Using the page while the URL names the chat gives the page the
            URL back, so its filters are written to its own address. */}
        <PageActivation
          enabled={chatOverPage && placement !== "slide"}
          href={pageHref}
        >
          {children}
        </PageActivation>
      </RouteScope>
    </ChatPlacementContext.Provider>
  );
}

export function useChatPlacement(): ChatPlacementState {
  return useContext(ChatPlacementContext);
}

/** Makes `route` the current route for what is inside. */
export function RouteScope({
  route,
  children,
}: {
  route: HeldRoute;
  children: ReactNode;
}) {
  return (
    <LocationContext.Provider value={route.location}>
      <RouteContext.Provider value={route.route}>
        {children}
      </RouteContext.Provider>
    </LocationContext.Provider>
  );
}

/** Marks the page's area: see `PageActivation`. */
export const PAGE_AREA_ATTRIBUTE = "data-page-scroll-container";

// === Internal helpers

const NEW_CHAT = "/chat";
const STORAGE_KEY = "archestra-chat-placement";
/** The length of the closing animations in `ChatPane`. */
const CLOSE_MS = 200;

interface HeldRoute {
  href: string;
  pathname: string;
  location: React.ContextType<typeof LocationContext>;
  route: React.ContextType<typeof RouteContext>;
}

const ChatPlacementContext = createContext<ChatPlacementState>({
  placement: null,
  setPlacement: () => {},
  open: false,
  chatHref: NEW_CHAT,
  close: () => {},
  chatRoute: null,
  pane: null,
});

function useLiveRoute(): HeldRoute {
  const location = useContext(LocationContext);
  const route = useContext(RouteContext);
  const pathname = usePathname();
  const search = useSearchParams().toString();
  return useMemo(
    () => ({
      href: `${pathname}${search ? `?${search}` : ""}`,
      pathname,
      location,
      route,
    }),
    [pathname, search, location, route],
  );
}

/** `live` while `isMine`, and after that the last one that was. */
function useHeldRoute(live: HeldRoute, isMine: boolean): HeldRoute | null {
  const [last, setLast] = useState<HeldRoute | null>(isMine ? live : null);
  if (isMine && last !== live) setLast(live);
  return useMemo(() => {
    if (isMine) return live;
    if (!last) return null;
    // The address as the reader left it, filters written in place included,
    // under a key of its own: later in-place writes belong to the live route.
    const { location } = last.location;
    const [pathname, search] = last.href.split("?");
    return {
      ...last,
      location: {
        ...last.location,
        location: {
          ...location,
          pathname,
          search: search ? `?${search}` : "",
          key: `${location.key}-held`,
        },
      },
    };
  }, [isMine, live, last]);
}

function PageActivation({
  enabled,
  href,
  children,
}: {
  enabled: boolean;
  href: string;
  children: ReactNode;
}) {
  const router = useRouter();
  useEffect(() => {
    if (!enabled) return;
    const activate = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (target?.closest(`[${PAGE_AREA_ATTRIBUTE}]`)) {
        router.replace(href, { scroll: false });
      }
    };
    document.addEventListener("pointerdown", activate, true);
    return () => document.removeEventListener("pointerdown", activate, true);
  }, [enabled, href, router]);
  return children;
}

/** Chat and what opens with it: projects, apps and rooms. */
function isChatPath(pathname: string): boolean {
  return (
    areaForPath(sidebarPathname(pathname)) === "chat" &&
    !pathname.startsWith("/chat/browser-preview/")
  );
}

/** Pages with the app's frame, which chat can open over. */
function isPageUnderChat(pathname: string): boolean {
  const area = areaForPath(sidebarPathname(pathname));
  return area === "main" || area === "settings" || pathname === "/account";
}

const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function readPlacement(): ChatPlacement {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return (
      CHAT_PLACEMENTS.find(({ value }) => value === stored)?.value ?? "slide"
    );
  } catch {
    return "slide";
  }
}

function writePlacement(placement: ChatPlacement) {
  try {
    window.localStorage.setItem(STORAGE_KEY, placement);
  } catch {
    // Storage blocked: chat keeps opening the default way.
  }
  for (const listener of listeners) listener();
}
