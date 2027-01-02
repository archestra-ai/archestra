import {
  archestraApiSdk,
  getChatItemGeneratingIndicatorTestId,
  getChatItemUnreadIndicatorTestId,
} from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { subDays } from "date-fns/subDays";
import { toast } from "sonner";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { preloadConversationActionParts } from "@/components/chat/conversation-actions";

// Mock ResizeObserver used by Radix UI components
global.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const mockRouterPush = vi.fn();
const mockRouterPrefetch = vi.fn();
const { mockUpdateRunMutate, mockUpdateRunMutateAsync } = vi.hoisted(() => ({
  mockUpdateRunMutate: vi.fn(),
  mockUpdateRunMutateAsync: vi.fn().mockResolvedValue(undefined),
}));

const mockOlderConversations = vi.hoisted(() => ({
  loaded: [] as unknown[],
  fetchNextPage: vi.fn(),
}));

// Mutable holder so the status-indicator matrix can vary the viewed route, the
// per-conversation session status, and the unread set per test (object props
// stay reassignable without tripping the prefer-const lint).
const mockChatState: {
  pathname: string;
  sessionStatusById: Record<string, string>;
} = {
  pathname: "/chat",
  sessionStatusById: {},
};

vi.mock("@/lib/navigation");

vi.mock("@/lib/auth/use-is-authenticated", () => ({
  useIsAuthenticated: () => true,
}));

vi.mock("@/lib/auth/auth.query");

vi.mock("@/lib/chat/chat-utils", () => ({
  getConversationDisplayTitle: (title: string | null) =>
    title ?? "Untitled chat",
}));

vi.mock("@/lib/chat/global-chat.context", () => ({
  useGlobalChat: () => ({
    animatingTitleIds: new Set(),
    markTitleAnimating: vi.fn(),
    generatingConversationIds: new Set(
      Object.entries(mockChatState.sessionStatusById)
        .filter(
          ([, status]) => status === "submitted" || status === "streaming",
        )
        .map(([id]) => id),
    ),
  }),
}));

// Mocked conversation data - will be set per test
let mockConversations: Array<{
  id: string;
  title: string | null;
  pinnedAt: string | null;
  updatedAt: string;
  messages: unknown[];
  agent: { id: string; name: string };
  projectId?: string | null;
  projectName?: string | null;
  projectIcon?: string | null;
  unread?: boolean;
  encryptedChat?: boolean;
  origin?: string;
  scheduledRun?: {
    id: string;
    triggerId: string;
    createdAt: string;
    runKind: "due" | "manual";
    scheduleName: string;
  };
}> = [];

const mockUseProjects = vi.fn();
let mockProjects: Array<{
  id: string;
  name: string;
  icon: string | null;
  pinnedAt: string | null;
}> = [];

// Apps-surface items (owned or external) for the sidebar's Pinned section.
let mockApps: Array<{
  source: "owned" | "external";
  id?: string;
  mcpServerId?: string;
  resourceUri?: string;
  name: string;
  icon?: string | null;
  pinnedAt: string | null;
}> = [];

// True while the pinned-apps request is still in flight.
let mockAppsLoading = false;

let mockRuns: Array<Record<string, unknown>> = [];

let useRealRunsQuery = false;
let useRealRunActions = false;
let mockSelectedRun: Record<string, unknown> | undefined;
vi.mock("sonner");
vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  getMyAgentRuns: vi.fn(),
  getMyAgentRun: vi.fn(),
  cancelAgentRun: vi.fn(),
  deleteAgentRun: vi.fn(),
}));
vi.mock("@/lib/agent-runtime.query", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/agent-runtime.query")>();
  return {
    useMyAgentRun: (taskId: string, enabled: boolean) =>
      useRealRunsQuery
        ? actual.useMyAgentRun(taskId, enabled)
        : { data: mockSelectedRun },
    useMyAgentRuns: (enabled: boolean, options: { pinned?: boolean }) =>
      useRealRunsQuery
        ? actual.useMyAgentRuns(enabled, options)
        : { data: mockRuns, isLoading: false },
    useUpdateAgentRun: () => ({
      mutate: mockUpdateRunMutate,
      mutateAsync: mockUpdateRunMutateAsync,
    }),
    useCancelAgentRun: () =>
      useRealRunActions
        ? actual.useCancelAgentRun()
        : {
            mutate: vi.fn(),
            mutateAsync: vi.fn(),
            isPending: false,
          },
    useDeleteAgentRun: () =>
      useRealRunActions
        ? actual.useDeleteAgentRun()
        : {
            mutate: vi.fn(),
            mutateAsync: vi.fn(),
            isPending: false,
          },
  };
});

vi.mock("@/lib/chat/chat.query", () => ({
  useOlderConversations: ({ enabled }: { enabled: boolean }) => ({
    data: enabled ? mockOlderConversations.loaded : [],
    pageCount: mockOlderConversations.loaded.length,
    hasNextPage: enabled && mockOlderConversations.loaded.length === 0,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    fetchNextPage: mockOlderConversations.fetchNextPage,
  }),
  useConversations: () => ({
    data: mockConversations,
    isLoading: false,
  }),
  useUpdateConversation: () => ({ mutateAsync: vi.fn() }),
  useDeleteConversation: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
  useGenerateConversationTitle: () => ({
    mutate: vi.fn(),
    isPending: false,
    variables: undefined,
  }),
  usePinConversation: () => ({ mutate: vi.fn() }),
  fetchConversation: vi.fn(),
}));

vi.mock("@/lib/config/config.query");

vi.mock("@/lib/projects/projects.query", () => ({
  SIDEBAR_PINNED_PROJECTS_QUERY: { pinned: true, limit: 100, offset: 0 },
  // Answers like the endpoint: `pinned` splits the list, results are paged.
  useProjects: (filters?: { pinned?: boolean; enabled?: boolean }) => {
    mockUseProjects(filters);
    const data =
      filters?.pinned === undefined
        ? mockProjects
        : mockProjects.filter((p) => Boolean(p.pinnedAt) === filters.pinned);
    return { data: { data, pagination: { total: data.length } } };
  },
  usePinProject: () => ({ mutate: vi.fn() }),
  useCreateProject: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useCreateProjectFromConversation: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
}));

vi.mock("@/lib/app.query", () => ({
  SIDEBAR_PINNED_APPS_QUERY: { limit: 100, offset: 0, pinned: true },
  useApps: () =>
    mockAppsLoading
      ? { data: undefined, isLoading: true }
      : { data: { data: mockApps }, isLoading: false },
  usePinApp: () => ({ mutate: vi.fn() }),
  useOpenAppInChat: () => ({ mutateAsync: vi.fn() }),
  useOpenExternalAppInChat: () => ({ mutateAsync: vi.fn() }),
}));

vi.mock("@/components/agent-icon", () => ({
  AgentIcon: ({ icon }: { icon?: string | null }) => (
    <span data-testid="project-emoji">{icon}</span>
  ),
}));

vi.mock("@/app/_parts/conversation-project-actions", () => ({
  // The real menu fetches and searches its own projects; this stand-in picks
  // the first fixture project.
  ConversationProjectActions: ({
    projectId,
    onProjectChange,
  }: {
    projectId: string | null;
    onProjectChange: (projectId: string | null) => Promise<void>;
  }) => (
    <button
      type="button"
      onClick={() =>
        void onProjectChange(projectId ? null : (mockProjects[0]?.id ?? null))
      }
    >
      {projectId ? "Remove from project" : "Add to project"}
    </button>
  ),
}));

// Pinned apps render their icon through this component: an owned app's own
// icon, an external one's backing MCP server registry icon. `fallback` is what
// each row shows when no icon is set, so the mock surfaces it.
vi.mock("@/components/mcp-catalog-icon", () => ({
  McpCatalogIcon: ({
    icon,
    fallback,
  }: {
    icon?: string | null;
    fallback?: { displayName?: string; name?: string };
  }) => (
    <span
      data-testid="app-catalog-icon"
      data-fallback={
        fallback ? (fallback.displayName ?? fallback.name) : "none"
      }
    >
      {icon}
    </span>
  ),
}));

// Minimal sidebar UI mock - render children directly
vi.mock("@/components/ui/sidebar", () => ({
  useSidebar: () => ({ isMobile: false, setOpenMobile: vi.fn() }),
  SidebarGroup: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SidebarGroupLabel: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SidebarGroupContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SidebarMenu: ({ children }: { children: React.ReactNode }) => (
    <ul>{children}</ul>
  ),
  SidebarMenuItem: ({ children }: { children: React.ReactNode }) => (
    <li>{children}</li>
  ),
  SidebarMenuButton: ({
    children,
    onClick,
  }: {
    children: React.ReactNode;
    onClick?: () => void;
    isActive?: boolean;
    className?: string;
  }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
  SidebarMenuSub: ({
    children,
  }: {
    children: React.ReactNode;
    className?: string;
  }) => <ul>{children}</ul>,
  SidebarMenuSubItem: ({ children, ...props }: React.ComponentProps<"li">) => (
    <li {...props}>{children}</li>
  ),
  SidebarMenuSubButton: ({
    children,
    onClick,
    asChild,
  }: {
    children: React.ReactNode;
    onClick?: () => void;
    className?: string;
    asChild?: boolean;
  }) =>
    asChild ? (
      children
    ) : (
      <button type="button" onClick={onClick}>
        {children}
      </button>
    ),
}));

vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuItem: ({
    children,
    onClick,
  }: {
    children: React.ReactNode;
    onClick?: () => void;
  }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));

vi.mock("@/components/ui/input", () => ({
  Input: () => <input />,
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onClick,
    onPointerDown,
    ...props
  }: {
    children: React.ReactNode;
    onClick?: React.MouseEventHandler<HTMLButtonElement>;
    onPointerDown?: React.PointerEventHandler<HTMLButtonElement>;
    [key: string]: unknown;
  }) => (
    <button
      type="button"
      onClick={onClick}
      onPointerDown={onPointerDown}
      aria-label={props["aria-label"] as string | undefined}
      aria-expanded={props["aria-expanded"] as boolean | undefined}
    >
      {children}
    </button>
  ),
}));

vi.mock("@/components/ui/typing-text", () => ({
  TypingText: ({ text }: { text: string }) => <span>{text}</span>,
}));

vi.mock("@/components/truncated-text", () => ({
  TruncatedText: ({ message }: { message: string }) => <span>{message}</span>,
}));

vi.mock("@/lib/utils/tailwind", () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(" "),
}));

vi.mock("lucide-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("lucide-react")>();
  return {
    ...actual,
    Folder: (props: React.SVGProps<SVGSVGElement>) => (
      <svg aria-label="projects icon" {...props} />
    ),
  };
});

// Import after mocks
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import {
  isNavigationPending,
  usePathname,
  useRouter,
  useSearchParams,
} from "@/lib/navigation";
import { ChatSidebarSection } from "./chat-sidebar-section";

beforeEach(() => {
  vi.mocked(isNavigationPending).mockReturnValue(false);
  // Pin the clock (midday, local time) so date-bucket labels are deterministic
  // — no flakes when a run crosses midnight or a DST transition.
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 6 /* July */, 16, 12));
  vi.mocked(useRouter).mockReturnValue({
    push: mockRouterPush,
    prefetch: mockRouterPrefetch,
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockImplementation(() => mockChatState.pathname);
  vi.mocked(useSearchParams).mockReturnValue({
    get: () => null,
  } as unknown as ReturnType<typeof useSearchParams>);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useSession).mockReturnValue({
    data: { user: { id: "user-1" } },
  } as ReturnType<typeof useSession>);
  vi.mocked(useFeature).mockReturnValue(true);
});

afterEach(() => {
  vi.useRealTimers();
  window.history.replaceState(null, "", "/");
});

/**
 * Stands in for the browser's IntersectionObserver (jsdom has none) and
 * returns a way to scroll a run-list loader into view. Like the real one, an
 * observer reports straight away on an element that is already in view: once
 * the list is scrolled to its end, any row observed there counts as visible.
 */
function stubSidebarLoaderObserver() {
  const observed = new Map<Element, IntersectionObserverCallback>();
  let scrolledToEnd = false;
  const report = (element: Element, callback: IntersectionObserverCallback) =>
    callback([{ isIntersecting: true, target: element } as never], {} as never);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(element: Element) {
        observed.set(element, this.callback);
        if (scrolledToEnd) {
          setTimeout(() => {
            if (observed.get(element) === this.callback) {
              report(element, this.callback);
            }
          });
        }
      }
      disconnect() {
        for (const [element, callback] of observed) {
          if (callback === this.callback) observed.delete(element);
        }
      }
    },
  );
  return async (label: string) => {
    const element = screen.getByRole("status", { name: label });
    scrolledToEnd = true;
    const callback = observed.get(element);
    if (callback) report(element, callback);
    await act(() => vi.advanceTimersByTimeAsync(0));
  };
}

function makeConv(
  id: string,
  title: string,
  opts?: { pinnedAt?: string; updatedAt?: string; lastMessageAt?: string },
) {
  const updatedAt = opts?.updatedAt ?? new Date().toISOString();
  return {
    id,
    title,
    userId: "user-1",
    pinnedAt: opts?.pinnedAt ?? null,
    updatedAt,
    lastMessageAt: opts?.lastMessageAt ?? updatedAt,
    messages: [],
    agent: { id: "agent-1", name: "Test Agent" },
  };
}

/** ISO timestamp n calendar days before now (0 = today, 1 = yesterday). */
function daysAgo(n: number) {
  return subDays(new Date(), n).toISOString();
}

// The conversation menu's project picker is a lazy chunk; load it first.
beforeAll(() => preloadConversationActionParts());

describe("ChatSidebarSection", () => {
  const fadeIn = {
    pending: () => true,
    done: () => {},
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockConversations = [];
    mockProjects = [];
    mockApps = [];
    mockAppsLoading = false;
    mockRuns = [];
    useRealRunsQuery = false;
    useRealRunActions = false;
    mockSelectedRun = undefined;
    mockChatState.pathname = "/chat";
    mockChatState.sessionStatusById = {};
    mockOlderConversations.loaded = [];
    mockOlderConversations.fetchNextPage.mockClear();
  });

  it("keeps project actions in the picker without a separate create action", () => {
    mockConversations = [
      { ...makeConv("chat-1", "Project planning"), origin: "user" },
    ];
    render(<ChatSidebarSection fadeIn={fadeIn} />);
    expect(
      screen.getByRole("button", { name: "Add to project" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Create project" }),
    ).not.toBeInTheDocument();
  });

  it("shows current runs and old pins immediately, then loads older runs as their list scrolls into view", async () => {
    useRealRunsQuery = true;
    const scrollIntoView = stubSidebarLoaderObserver();
    const makeRun = (
      taskId: string,
      title: string,
      pinnedAt: string | null = null,
    ) => ({
      taskId,
      title,
      pinnedAt,
      startedAt: daysAgo(2),
      endedAt: daysAgo(1),
      stateChangedAt: daysAgo(1),
      state: "TASK_STATE_COMPLETED",
      agent: { id: "agent-1", name: "Runtime", icon: null },
    });
    vi.mocked(archestraApiSdk.getMyAgentRuns).mockImplementation(
      async ({
        query,
      }: Parameters<typeof archestraApiSdk.getMyAgentRuns>[0] = {}) =>
        ({
          data: {
            data: query?.pinned
              ? [
                  query.offset
                    ? makeRun("older-pin", "Older pinned run", daysAgo(300))
                    : makeRun("old-pin", "Old pinned run", daysAgo(200)),
                ]
              : query?.offset
                ? [makeRun("older", "Older run")]
                : [makeRun("current", "Current run")],
            pagination: { hasNext: !query?.offset },
          },
          error: undefined,
        }) as never,
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <ChatSidebarSection fadeIn={fadeIn} />
      </QueryClientProvider>,
    );
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("Current run")).toBeInTheDocument();
    expect(screen.getByText("Old pinned run")).toBeInTheDocument();
    expect(screen.queryByText("Older run")).not.toBeInTheDocument();
    expect(screen.queryByText("Older pinned run")).not.toBeInTheDocument();
    expect(archestraApiSdk.getMyAgentRuns).toHaveBeenCalledTimes(2);
    await scrollIntoView("Loading more runs");
    expect(screen.getByText("Older run")).toBeInTheDocument();
    expect(
      screen.queryByRole("status", { name: "Loading more runs" }),
    ).not.toBeInTheDocument();
    await scrollIntoView("Loading more pinned runs");
    expect(screen.getByText("Older pinned run")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(archestraApiSdk.getMyAgentRuns).toHaveBeenCalledTimes(4);
    fireEvent.click(screen.getByText("Older run"));
    expect(mockRouterPush).toHaveBeenCalledWith("/chat/runs/older");
    queryClient.clear();
  });

  it("stops loading older runs after a failed page until the retry row is clicked", async () => {
    useRealRunsQuery = true;
    const scrollIntoView = stubSidebarLoaderObserver();
    let olderPageFails = true;
    const run = (taskId: string, title: string) => ({
      taskId,
      title,
      pinnedAt: null,
      startedAt: daysAgo(2),
      endedAt: daysAgo(1),
      stateChangedAt: daysAgo(1),
      state: "TASK_STATE_COMPLETED",
      agent: { id: "agent-1", name: "Runtime", icon: null },
    });
    vi.mocked(archestraApiSdk.getMyAgentRuns).mockImplementation(
      async ({
        query,
      }: Parameters<typeof archestraApiSdk.getMyAgentRuns>[0] = {}) => {
        if (query?.pinned) {
          return {
            data: { data: [], pagination: { hasNext: false } },
            error: undefined,
          } as never;
        }
        if (query?.offset && olderPageFails) {
          return {
            data: undefined,
            error: { error: { message: "unavailable" } },
          } as never;
        }
        return {
          data: {
            data: [
              query?.offset
                ? run("older", "Older run")
                : run("current", "Current run"),
            ],
            pagination: { hasNext: !query?.offset },
          },
          error: undefined,
        } as never;
      },
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <ChatSidebarSection fadeIn={fadeIn} />
      </QueryClientProvider>,
    );
    await act(() => vi.advanceTimersByTimeAsync(0));
    await scrollIntoView("Loading more runs");
    const calls = vi.mocked(archestraApiSdk.getMyAgentRuns).mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(archestraApiSdk.getMyAgentRuns).toHaveBeenCalledTimes(calls);
    expect(screen.queryByText("Older run")).not.toBeInTheDocument();
    olderPageFails = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry loading runs" }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("Older run")).toBeInTheDocument();
    queryClient.clear();
  });

  it("keeps the selected older session reachable and preserves chat unread state", async () => {
    useRealRunsQuery = true;
    mockChatState.pathname = "/chat/runs/selected-session";
    mockConversations = [
      { ...makeConv("unread-chat", "Unread chat"), unread: true },
      makeConv("extra-chat-1", "Another recent chat"),
      makeConv("extra-chat-2", "Third recent chat"),
    ];
    vi.mocked(archestraApiSdk.getMyAgentRuns).mockResolvedValue({
      data: { data: [], pagination: { hasNext: false } },
      error: undefined,
    } as never);
    vi.mocked(archestraApiSdk.getMyAgentRun).mockResolvedValue({
      data: {
        taskId: "selected-turn",
        viewerRole: "owner",
        sessionId: "selected-session",
        title: "Selected retained run",
        pinnedAt: null,
        startedAt: daysAgo(200),
        endedAt: daysAgo(200),
        stateChangedAt: daysAgo(200),
        state: "TASK_STATE_COMPLETED",
        workspace: null,
        agent: { id: "agent-1", name: "Runtime", icon: null },
      },
      error: undefined,
    } as never);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <ChatSidebarSection fadeIn={fadeIn} slots={1} />
      </QueryClientProvider>,
    );
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("Selected retained run")).toBeInTheDocument();
    expect(
      screen.getByTestId(getChatItemUnreadIndicatorTestId("unread-chat")),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByText("Selected retained run"));
    expect(mockRouterPush).toHaveBeenCalledWith("/chat/runs/selected-session");
    queryClient.clear();
  });

  it("does not render when no conversations exist", () => {
    mockConversations = [];
    const { container } = render(<ChatSidebarSection fadeIn={fadeIn} />);
    expect(container.innerHTML).toBe("");
  });

  it("links an OpenAPPA configuration session to its chat, warming the route on hover", () => {
    mockConversations = [
      { ...makeConv("policy-session", "Review policy"), origin: "user" },
    ];
    render(<ChatSidebarSection fadeIn={fadeIn} />);
    const row = screen.getByRole("link", { name: /Review policy/ });
    expect(row).toHaveAttribute("href", "/chat/policy-session");
    expect(mockRouterPrefetch).not.toHaveBeenCalled();
    fireEvent.mouseEnter(row);
    expect(mockRouterPrefetch).toHaveBeenCalledWith("/chat/policy-session");
  });

  it("lists pinned chats first with no heading, and folds each history group by its label", () => {
    mockConversations = [
      makeConv("pinned", "Pinned chat", { pinnedAt: new Date().toISOString() }),
      makeConv("today", "Today's chat"),
      makeConv("week", "This week's chat", { lastMessageAt: daysAgo(3) }),
    ];
    render(<ChatSidebarSection fadeIn={fadeIn} />);
    // The pin control already says what these are.
    expect(screen.queryByRole("heading", { name: "Pinned" })).toBeNull();
    const pinned = screen.getByRole("region", { name: "Pinned" });
    expect(pinned).toHaveTextContent("Pinned chat");
    const today = screen.getByRole("button", { name: "Today" });
    const week = screen.getByRole("button", { name: "Previous 7 days" });
    fireEvent.click(today);
    expect(today).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Today's chat")).not.toBeInTheDocument();
    expect(screen.getByText("This week's chat")).toBeInTheDocument();
    expect(screen.getByText("Pinned chat")).toBeInTheDocument();
    fireEvent.click(week);
    expect(screen.queryByText("This week's chat")).not.toBeInTheDocument();
    fireEvent.click(today);
    expect(screen.getByText("Today's chat")).toBeInTheDocument();
  });

  it("starts a chat's title at the row's edge, with its marks after it", () => {
    mockConversations = [
      makeConv("plain", "Plain chat"),
      { ...makeConv("locked", "Locked chat"), encryptedChat: true },
      { ...makeConv("unread-chat", "Unread chat"), unread: true },
    ];
    render(<ChatSidebarSection fadeIn={fadeIn} />);
    const contentOf = (title: string) =>
      screen.getByText(title).closest("a")?.querySelector("span");
    // No empty icon slot in front of the title.
    expect(contentOf("Plain chat")?.firstElementChild).toHaveTextContent(
      "Plain chat",
    );
    const locked = contentOf("Locked chat");
    expect(locked?.firstElementChild).toHaveTextContent("Locked chat");
    expect(
      within(locked as HTMLElement).getByRole("img", { name: "Encrypted" }),
    ).toBeInTheDocument();
    // Unread is a neutral mark named in words, not an attention colour.
    const unread = screen.getByRole("img", { name: "Unread" });
    expect(unread.innerHTML).not.toMatch(/amber/);
  });

  it("puts chat search on the history's first label", () => {
    mockConversations = [makeConv("plain", "Plain chat")];
    render(
      <ChatSidebarSection
        fadeIn={fadeIn}
        searchAction={<button type="button">Search chats</button>}
      />,
    );
    // Beside the "Today" label's fold button, on the same row.
    const row = screen.getByRole("button", { name: "Search chats" })
      .parentElement as HTMLElement;
    expect(within(row).getByRole("button", { name: /^Today/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it.each([false, true])(
    "shows one task and opens its newest run (pinned: %s)",
    (pinned) => {
      mockConversations = [
        {
          ...makeConv("older-chat", "Repeated prompt"),
          origin: "schedule_trigger",
          scheduledRun: {
            id: "older-run",
            triggerId: "trigger-1",
            createdAt: "2025-01-01T00:00:00Z",
            runKind: "due",
            scheduleName: "Daily summary",
          },
        },
        {
          ...makeConv(
            "scheduled-chat",
            "Repeated prompt",
            pinned ? { pinnedAt: new Date().toISOString() } : undefined,
          ),
          origin: "schedule_trigger",
          projectId: "project-1",
          projectName: "Reports",
          scheduledRun: {
            id: "run-1",
            triggerId: "trigger-1",
            createdAt: new Date().toISOString(),
            runKind: "manual",
            scheduleName: "Daily summary",
          },
        },
      ];
      render(<ChatSidebarSection fadeIn={fadeIn} />);
      expect(screen.getAllByLabelText("Scheduled task")).toHaveLength(1);
      expect(
        screen.getByRole("link", { name: /Daily summary/ }),
      ).toHaveAttribute(
        "href",
        "/chat/scheduled-chat?scheduleTriggerId=trigger-1&scheduleRunId=run-1",
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Open project Reports" }),
      );
      expect(mockRouterPush).toHaveBeenCalledExactlyOnceWith(
        "/projects/project-1",
      );
    },
  );

  it("interweaves a durable run with chats and opens its terminal", () => {
    mockConversations = [
      makeConv("c1", "Earlier chat", {
        updatedAt: "2026-07-16T09:00:00Z",
        lastMessageAt: "2026-07-16T09:00:00Z",
      }),
    ];
    mockRuns = [
      {
        id: "run-1",
        taskId: "task-1",
        agentId: "agent-1",
        organizationId: "org-1",
        actorUserId: "user-1",
        title: "Add export command",
        pinnedAt: null,
        deploymentName: "agent-agent-1-task-1",
        backend: "kubernetes",
        runtimeScope: "archestra-dev",
        virtualApiKeyId: null,
        startedAt: new Date(Date.now() - 30 * 60_000).toISOString(),
        endedAt: null,
        state: "TASK_STATE_WORKING",
        stateChangedAt: "2026-07-16T10:00:00Z",
        hardDeadlineAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
        lastModelActivityAt: new Date(Date.now() - 20 * 60_000).toISOString(),
        statusReason: null,
        prompt: "Add the export command",
        agent: { id: "agent-1", name: "Codex", icon: null },
      },
    ];

    render(<ChatSidebarSection fadeIn={fadeIn} />);

    expect(screen.getByText("Add export command")).toBeInTheDocument();
    expect(
      screen.getByLabelText("Running · quiet for 20m"),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Run actions")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Add export command"));
    expect(mockRouterPush).toHaveBeenCalledWith("/chat/runs/task-1");
  });

  it.each(["Stop", "Delete"] as const)(
    "keeps a refused %s open for retry and leaves the current run only after successful deletion",
    async (action) => {
      vi.useRealTimers();
      useRealRunActions = true;
      mockChatState.pathname = "/chat/runs/session-1";
      window.history.replaceState(null, "", mockChatState.pathname);
      mockRuns = [
        {
          taskId: "task-1",
          sessionId: "session-1",
          title: "Synthetic run",
          pinnedAt: null,
          startedAt: new Date().toISOString(),
          endedAt: action === "Stop" ? null : new Date().toISOString(),
          state:
            action === "Stop" ? "TASK_STATE_WORKING" : "TASK_STATE_COMPLETED",
          stateChangedAt: new Date().toISOString(),
        },
      ];
      const request = vi.mocked(
        action === "Stop"
          ? archestraApiSdk.cancelAgentRun
          : archestraApiSdk.deleteAgentRun,
      );
      request
        .mockResolvedValueOnce({
          error: {
            error: {
              message: "The run changed. Try again.",
              type: "api_conflict_error",
            },
          },
        } as never)
        .mockResolvedValueOnce({ data: {} } as never);
      const queryClient = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      render(
        <QueryClientProvider client={queryClient}>
          <ChatSidebarSection fadeIn={fadeIn} />
        </QueryClientProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: action }));
      const dialog = screen.getByRole("dialog");
      const confirm = within(dialog).getByRole("button", {
        name: `${action} run`,
      });
      fireEvent.submit(confirm.closest("form")!);
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
      expect(screen.getByRole("dialog")).toBeVisible();
      expect(mockRouterPush).not.toHaveBeenCalled();
      await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
      fireEvent.submit(confirm.closest("form")!);
      await waitFor(() =>
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
      );
      expect(request).toHaveBeenCalledTimes(2);
      expect(toast.error).toHaveBeenCalledTimes(1);
      if (action === "Delete") {
        expect(mockRouterPush).toHaveBeenCalledWith("/chat");
      } else {
        expect(mockRouterPush).not.toHaveBeenCalled();
      }
      queryClient.clear();
    },
  );

  it.each([
    "same run",
    "another run",
    "unmounted",
    "older task URL",
    "another alias",
    "loading another page",
  ] as const)(
    "checks the live route after a delayed deletion (%s)",
    async (destination) => {
      vi.useRealTimers();
      useRealRunActions = true;
      mockChatState.pathname =
        destination === "older task URL"
          ? "/chat/runs/older-task"
          : "/chat/runs/session-1";
      window.history.replaceState(null, "", mockChatState.pathname);
      mockRuns = [
        {
          taskId: "task-1",
          sessionId: "session-1",
          title: "Synthetic delayed deletion",
          pinnedAt: null,
          startedAt: new Date().toISOString(),
          endedAt: new Date().toISOString(),
          state: "TASK_STATE_COMPLETED",
          stateChangedAt: new Date().toISOString(),
        },
      ];
      mockSelectedRun = { ...mockRuns[0], viewerRole: "owner" };
      let finishDelete: (() => void) | undefined;
      vi.mocked(archestraApiSdk.deleteAgentRun).mockReturnValueOnce(
        new Promise<never>((resolve) => {
          finishDelete = () => resolve({ data: { deleted: true } } as never);
        }),
      );
      const queryClient = new QueryClient({
        defaultOptions: {
          mutations: { retry: false },
          queries: { retry: false },
        },
      });
      const view = render(
        <QueryClientProvider client={queryClient}>
          <ChatSidebarSection fadeIn={fadeIn} />
        </QueryClientProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      const dialog = screen.getByRole("dialog");
      fireEvent.submit(
        within(dialog)
          .getByRole("button", { name: "Delete run" })
          .closest("form")!,
      );
      await waitFor(() => expect(finishDelete).toBeDefined());
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      if (destination === "another run") {
        window.history.replaceState(null, "", "/chat/runs/other-run");
      } else if (destination === "loading another page") {
        vi.mocked(isNavigationPending).mockReturnValue(true);
      } else if (destination === "another alias") {
        mockChatState.pathname = "/chat/runs/older-task";
        window.history.replaceState(null, "", mockChatState.pathname);
        view.rerender(
          <QueryClientProvider client={queryClient}>
            <ChatSidebarSection fadeIn={fadeIn} />
          </QueryClientProvider>,
        );
      } else if (destination === "unmounted") {
        view.unmount();
      }
      await act(async () => finishDelete?.());
      if (
        destination === "another run" ||
        destination === "loading another page"
      ) {
        expect(mockRouterPush).not.toHaveBeenCalled();
      } else {
        await waitFor(() =>
          expect(mockRouterPush).toHaveBeenCalledWith("/chat"),
        );
      }
      queryClient.clear();
    },
  );

  it("requests a durable pin from a run's sidebar menu", () => {
    mockRuns = [
      {
        id: "run-1",
        taskId: "task-1",
        title: "Keep this run handy",
        pinnedAt: null,
        startedAt: "2026-07-16T10:00:00Z",
        endedAt: null,
        state: "TASK_STATE_WORKING",
        stateChangedAt: "2026-07-16T10:00:00Z",
      },
    ];

    render(<ChatSidebarSection fadeIn={fadeIn} />);

    fireEvent.click(screen.getByRole("button", { name: "Pin" }));
    expect(mockUpdateRunMutate).toHaveBeenCalledWith({
      taskId: "task-1",
      pinnedAt: new Date().toISOString(),
    });
  });

  it("moves a run into and out of a project from its sidebar menu", () => {
    mockProjects = [
      {
        id: "project-1",
        name: "Release work",
        icon: null,
        pinnedAt: null,
      },
    ];
    mockRuns = [
      {
        id: "run-1",
        taskId: "task-1",
        title: "Project run",
        projectId: null,
        projectName: null,
        pinnedAt: null,
        startedAt: "2026-07-16T10:00:00Z",
        endedAt: null,
        state: "TASK_STATE_WORKING",
        stateChangedAt: "2026-07-16T10:00:00Z",
      },
    ];

    const { rerender } = render(<ChatSidebarSection fadeIn={fadeIn} />);
    fireEvent.click(screen.getByRole("button", { name: "Add to project" }));
    expect(mockUpdateRunMutateAsync).toHaveBeenCalledWith({
      taskId: "task-1",
      projectId: "project-1",
    });

    mockRuns = [
      {
        ...mockRuns[0],
        projectId: "project-1",
        projectName: "Release work",
      },
    ];
    rerender(<ChatSidebarSection fadeIn={fadeIn} />);
    expect(screen.getByText("Release work")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Open project Release work" }),
    );
    expect(mockRouterPush).toHaveBeenCalledWith("/projects/project-1");
    fireEvent.click(
      screen.getByRole("button", { name: "Remove from project" }),
    );
    expect(mockUpdateRunMutateAsync).toHaveBeenLastCalledWith({
      taskId: "task-1",
      projectId: null,
    });
  });

  it("renders a pinned run outside the recent timeline and can unpin it", () => {
    mockRuns = [
      {
        id: "run-1",
        taskId: "task-1",
        title: "Pinned run",
        pinnedAt: "2026-07-16T11:00:00Z",
        startedAt: "2026-07-16T10:00:00Z",
        endedAt: null,
        state: "TASK_STATE_WORKING",
        stateChangedAt: "2026-07-16T10:00:00Z",
      },
    ];

    render(<ChatSidebarSection fadeIn={fadeIn} />);

    expect(screen.getByRole("region", { name: "Pinned" })).toHaveTextContent(
      "Pinned run",
    );
    expect(screen.queryByText("Today")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Unpin" }));
    expect(mockUpdateRunMutate).toHaveBeenCalledWith({
      taskId: "task-1",
      pinnedAt: null,
    });
  });

  it("shows 3 recent chats when no chats are pinned", () => {
    mockConversations = [
      makeConv("c1", "Chat One", { updatedAt: "2026-01-05T00:00:00Z" }),
      makeConv("c2", "Chat Two", { updatedAt: "2026-01-04T00:00:00Z" }),
      makeConv("c3", "Chat Three", { updatedAt: "2026-01-03T00:00:00Z" }),
      makeConv("c4", "Chat Four", { updatedAt: "2026-01-02T00:00:00Z" }),
      makeConv("c5", "Chat Five", { updatedAt: "2026-01-01T00:00:00Z" }),
    ];

    render(<ChatSidebarSection fadeIn={fadeIn} />);

    // Should show first 3 recent (conversations come pre-sorted from API)
    expect(screen.getByText("Chat One")).toBeInTheDocument();
    expect(screen.getByText("Chat Two")).toBeInTheDocument();
    expect(screen.getByText("Chat Three")).toBeInTheDocument();

    // Should NOT show the 4th and 5th
    expect(screen.queryByText("Chat Four")).not.toBeInTheDocument();
    expect(screen.queryByText("Chat Five")).not.toBeInTheDocument();

    // Should show "More" to open search
    expect(screen.getByText("More")).toBeInTheDocument();
  });

  it('"More" opens the palette on every chat', () => {
    mockConversations = Array.from({ length: 5 }, (_, index) =>
      makeConv(`c${index}`, `Chat ${index}`),
    );
    const opened = vi.fn();
    window.addEventListener("open-conversation-search", opened);
    render(<ChatSidebarSection fadeIn={fadeIn} />);

    fireEvent.click(screen.getByText("More"));

    expect(opened.mock.calls[0][0].detail).toEqual({ allChats: true });
    window.removeEventListener("open-conversation-search", opened);
  });

  it("lists the whole history and loads older chats as it scrolls", async () => {
    const scrollIntoView = stubSidebarLoaderObserver();
    mockConversations = Array.from({ length: 5 }, (_, index) =>
      makeConv(`c${index}`, `Chat ${index}`),
    );
    const view = render(<ChatSidebarSection wholeHistory fadeIn={fadeIn} />);

    expect(screen.getByText("Chat 4")).toBeInTheDocument();
    expect(screen.queryByText("More")).not.toBeInTheDocument();

    await scrollIntoView("Loading more chats");
    expect(mockOlderConversations.fetchNextPage).toHaveBeenCalled();

    mockOlderConversations.loaded = [makeConv("old", "Very old chat")];
    view.rerender(<ChatSidebarSection wholeHistory fadeIn={fadeIn} />);
    expect(screen.getByText("Very old chat")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("shows pinned and recents in separate sections", () => {
    mockConversations = [
      makeConv("c1", "Pinned One", {
        pinnedAt: "2026-01-05T00:00:00Z",
        updatedAt: "2026-01-05T00:00:00Z",
      }),
      makeConv("c2", "Pinned Two", {
        pinnedAt: "2026-01-04T00:00:00Z",
        updatedAt: "2026-01-04T00:00:00Z",
      }),
      makeConv("c3", "Pinned Three", {
        pinnedAt: "2026-01-03T00:00:00Z",
        updatedAt: "2026-01-03T00:00:00Z",
      }),
      makeConv("c4", "Unpinned One", { updatedAt: "2026-01-02T00:00:00Z" }),
    ];

    render(<ChatSidebarSection fadeIn={fadeIn} />);

    // Pinned rows have no label; recents render under an age bucket
    // (2026-01-02 is long past, so it lands in "Older").
    expect(screen.getByRole("region", { name: "Pinned" })).toBeInTheDocument();
    expect(screen.getByText("Older")).toBeInTheDocument();

    // Pinned chats are not capped by the recents budget — all 3 show...
    expect(screen.getByText("Pinned One")).toBeInTheDocument();
    expect(screen.getByText("Pinned Two")).toBeInTheDocument();
    expect(screen.getByText("Pinned Three")).toBeInTheDocument();

    // ...and the unpinned chat still shows under Recents.
    expect(screen.getByText("Unpinned One")).toBeInTheDocument();

    // Only 1 unpinned recent, so no "More".
    expect(screen.queryByText("More")).not.toBeInTheDocument();
  });

  it("shows all recents when within the slot budget", () => {
    mockConversations = [
      makeConv("c1", "Pinned Chat", {
        pinnedAt: "2026-01-05T00:00:00Z",
        updatedAt: "2026-01-05T00:00:00Z",
      }),
      makeConv("c2", "Recent One", { updatedAt: "2026-01-04T00:00:00Z" }),
      makeConv("c3", "Recent Two", { updatedAt: "2026-01-03T00:00:00Z" }),
      makeConv("c4", "Recent Three", { updatedAt: "2026-01-02T00:00:00Z" }),
    ];

    render(<ChatSidebarSection fadeIn={fadeIn} />);

    // Pinned shows in its own section; all 3 recents fit the slot budget.
    expect(screen.getByText("Pinned Chat")).toBeInTheDocument();
    expect(screen.getByText("Recent One")).toBeInTheDocument();
    expect(screen.getByText("Recent Two")).toBeInTheDocument();
    expect(screen.getByText("Recent Three")).toBeInTheDocument();

    // 3 unpinned == slots, so no "More".
    expect(screen.queryByText("More")).not.toBeInTheDocument();
  });

  it("does not render date sections or 'More' when all chats are pinned", () => {
    mockConversations = [
      makeConv("c1", "Pinned A", {
        pinnedAt: "2026-01-05T00:00:00Z",
        updatedAt: "2026-01-05T00:00:00Z",
      }),
      makeConv("c2", "Pinned B", {
        pinnedAt: "2026-01-04T00:00:00Z",
        updatedAt: "2026-01-04T00:00:00Z",
      }),
    ];

    render(<ChatSidebarSection fadeIn={fadeIn} />);

    expect(screen.getByRole("region", { name: "Pinned" })).toBeInTheDocument();
    expect(screen.getByText("Pinned A")).toBeInTheDocument();
    expect(screen.getByText("Pinned B")).toBeInTheDocument();

    // No unpinned chats → no date sections and no dangling "More".
    expect(screen.queryByText("Today")).not.toBeInTheDocument();
    expect(screen.queryByText("Older")).not.toBeInTheDocument();
    expect(screen.queryByText("More")).not.toBeInTheDocument();
  });

  it("groups recents into Today, Previous 7 days, Previous 30 days and Older, not one label per day", () => {
    mockConversations = [
      makeConv("c1", "Today Chat", { lastMessageAt: daysAgo(0) }),
      makeConv("c2", "Yesterday Chat", { lastMessageAt: daysAgo(1) }),
      makeConv("c3", "This Week Chat", { lastMessageAt: daysAgo(3) }),
      makeConv("c5", "This Month Chat", { lastMessageAt: daysAgo(20) }),
      makeConv("c4", "Old Chat", { lastMessageAt: daysAgo(60) }),
    ];

    render(<ChatSidebarSection slots={5} fadeIn={fadeIn} />);

    expect(
      screen
        .getAllByRole("button", { expanded: true })
        .map((label) => label.textContent),
    ).toEqual(["Today", "Previous 7 days", "Previous 30 days", "Older"]);
    expect(screen.queryByText("Yesterday")).not.toBeInTheDocument();
    expect(screen.getByText("This Month Chat")).toBeInTheDocument();

    expect(screen.getByText("Today Chat")).toBeInTheDocument();
    expect(screen.getByText("Yesterday Chat")).toBeInTheDocument();
    expect(screen.getByText("This Week Chat")).toBeInTheDocument();
    expect(screen.getByText("Old Chat")).toBeInTheDocument();

    // All 4 fit the slot budget, so no "More".
    expect(screen.queryByText("More")).not.toBeInTheDocument();
  });

  it("only renders date sections for non-empty buckets and keeps 'More' in the last one", () => {
    mockConversations = [
      makeConv("c1", "Today One", { lastMessageAt: daysAgo(0) }),
      makeConv("c2", "Today Two", { lastMessageAt: daysAgo(0) }),
      makeConv("c3", "Today Three", { lastMessageAt: daysAgo(0) }),
      makeConv("c4", "Today Four", { lastMessageAt: daysAgo(0) }),
    ];

    render(<ChatSidebarSection fadeIn={fadeIn} />);

    // Only the "Today" bucket has visible chats (default 3 slots).
    expect(screen.getByText("Today")).toBeInTheDocument();
    expect(screen.queryByText("Yesterday")).not.toBeInTheDocument();
    expect(screen.queryByText("Older")).not.toBeInTheDocument();

    // 4th chat falls behind the slot budget → "More" affordance.
    expect(screen.queryByText("Today Four")).not.toBeInTheDocument();
    expect(screen.getByText("More")).toBeInTheDocument();
  });

  it("does not show 'More' when total conversations fit in slots", () => {
    mockConversations = [
      makeConv("c1", "Only Chat", { updatedAt: "2026-01-01T00:00:00Z" }),
    ];

    render(<ChatSidebarSection fadeIn={fadeIn} />);

    expect(screen.getByText("Only Chat")).toBeInTheDocument();
    expect(screen.queryByText("More")).not.toBeInTheDocument();
  });

  it("asks the server for pinned projects only", () => {
    mockProjects = [
      {
        id: "project-1",
        name: "Pinned one",
        icon: null,
        pinnedAt: "2026-01-05T00:00:00Z",
      },
      { id: "project-2", name: "Not pinned", icon: null, pinnedAt: null },
    ];

    render(<ChatSidebarSection fadeIn={fadeIn} />);

    // The sidebar never asks for the whole list: every chat page renders it.
    for (const [filters] of mockUseProjects.mock.calls) {
      expect(filters).toMatchObject({ pinned: true, limit: 100, offset: 0 });
    }
    expect(screen.getByText("Pinned one")).toBeInTheDocument();
    expect(screen.queryByText("Not pinned")).not.toBeInTheDocument();
  });

  it("shows a pinned project's emoji and name when an emoji is present", () => {
    mockProjects = [
      {
        id: "project-1",
        name: "Generic Project",
        icon: "📌",
        pinnedAt: "2026-01-05T00:00:00Z",
      },
    ];

    render(<ChatSidebarSection fadeIn={fadeIn} />);

    expect(screen.getByText("Generic Project")).toBeInTheDocument();
    expect(screen.queryByLabelText("projects icon")).not.toBeInTheDocument();
    expect(screen.getByTestId("project-emoji")).toHaveTextContent("📌");
  });

  it("shows the project folder icon and name when no emoji is set", () => {
    mockProjects = [
      {
        id: "project-1",
        name: "Generic Project",
        icon: null,
        pinnedAt: "2026-01-05T00:00:00Z",
      },
    ];

    render(<ChatSidebarSection fadeIn={fadeIn} />);

    expect(screen.getByText("Generic Project")).toBeInTheDocument();
    expect(screen.getByLabelText("projects icon")).toBeInTheDocument();
    expect(screen.queryByTestId("project-emoji")).not.toBeInTheDocument();
  });

  it("shows pinned apps (owned and external) in the Pinned section, each with its own icon", () => {
    mockApps = [
      {
        source: "owned",
        id: "app-1",
        name: "Sprint Board",
        icon: "🚀",
        pinnedAt: "2026-01-05T00:00:00Z",
      },
      {
        source: "external",
        mcpServerId: "server-1",
        resourceUri: "ui://pm/board.html",
        name: "Archestra PM / show_board",
        icon: "📋",
        pinnedAt: "2026-01-04T00:00:00Z",
      },
      {
        source: "owned",
        id: "app-2",
        name: "Unpinned App",
        pinnedAt: null,
      },
    ];

    render(<ChatSidebarSection fadeIn={fadeIn} />);

    expect(screen.getByRole("region", { name: "Pinned" })).toBeInTheDocument();
    expect(screen.getByText("Sprint Board")).toBeInTheDocument();
    expect(screen.getByText("Archestra PM / show_board")).toBeInTheDocument();
    expect(screen.queryByText("Unpinned App")).not.toBeInTheDocument();
    // Each pinned row shows its own icon — the owned app's, and the external
    // app's backing MCP server one.
    expect(
      screen.getAllByTestId("app-catalog-icon").map((el) => el.textContent),
    ).toEqual(["🚀", "📋"]);
  });

  it("draws the Pinned list once every pinned source has answered, in pin order", () => {
    mockConversations = [
      makeConv("chat-1", "Pinned chat", { pinnedAt: "2026-01-04T00:00:00Z" }),
    ];
    mockApps = [
      {
        source: "owned",
        id: "app-1",
        name: "Sprint Board",
        pinnedAt: "2026-01-05T00:00:00Z",
      },
    ];
    mockAppsLoading = true;

    const { rerender } = render(<ChatSidebarSection fadeIn={fadeIn} />);
    // Chats are in, apps are not: showing the chat now would push it down a
    // row as soon as the more recently pinned app lands.
    expect(screen.queryByRole("region", { name: "Pinned" })).toBeNull();
    expect(screen.queryByText("Pinned chat")).not.toBeInTheDocument();

    mockAppsLoading = false;
    rerender(<ChatSidebarSection fadeIn={fadeIn} />);
    expect(screen.getByRole("region", { name: "Pinned" })).toBeInTheDocument();
    const boardRow = screen.getByText("Sprint Board");
    const chatRow = screen.getByText("Pinned chat");
    expect(
      boardRow.compareDocumentPosition(chatRow) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("routes an app without an icon through the fallback for its kind", () => {
    mockApps = [
      {
        source: "owned",
        id: "app-1",
        name: "Sprint Board",
        icon: null,
        pinnedAt: "2026-01-05T00:00:00Z",
      },
      {
        source: "external",
        mcpServerId: "server-1",
        resourceUri: "ui://pm/board.html",
        name: "Archestra PM / show_board",
        icon: null,
        pinnedAt: "2026-01-04T00:00:00Z",
      },
    ];

    render(<ChatSidebarSection fadeIn={fadeIn} />);

    // McpCatalogIcon owns the fallback glyph; the sidebar routes a null icon
    // through it rather than hardcoding one — asking for the app window on an
    // owned app and leaving the external one on the default server glyph.
    const icons = screen.getAllByTestId("app-catalog-icon");
    expect(icons.map((el) => el.textContent)).toEqual(["", ""]);
    expect(icons.map((el) => el.getAttribute("data-fallback"))).toEqual([
      "AppWindow",
      "none",
    ]);
  });

  it("shows a chat's project emoji and name when its project has an emoji", () => {
    mockConversations = [
      {
        ...makeConv("c1", "Project Chat"),
        projectId: "project-1",
        projectName: "Generic Project",
        projectIcon: "📌",
      },
    ];

    render(<ChatSidebarSection fadeIn={fadeIn} />);

    expect(screen.getByText("Project Chat")).toBeInTheDocument();
    expect(screen.getByText("Generic Project")).toBeInTheDocument();
    expect(screen.queryByLabelText("projects icon")).not.toBeInTheDocument();
    expect(screen.getByTestId("project-emoji")).toHaveTextContent("📌");
    fireEvent.click(
      screen.getByRole("button", { name: "Open project Generic Project" }),
    );
    expect(mockRouterPush).toHaveBeenCalledWith("/projects/project-1");
  });

  it("shows a chat's project folder icon and name when the project has no emoji", () => {
    mockConversations = [
      {
        ...makeConv("c1", "Project Chat"),
        projectId: "project-1",
        projectName: "Generic Project",
        projectIcon: null,
      },
    ];

    render(<ChatSidebarSection fadeIn={fadeIn} />);

    expect(screen.getByText("Project Chat")).toBeInTheDocument();
    expect(screen.getByText("Generic Project")).toBeInTheDocument();
    expect(screen.getByLabelText("projects icon")).toBeInTheDocument();
    expect(screen.queryByTestId("project-emoji")).not.toBeInTheDocument();
  });
});

// Coverage matrix for the sidebar status indicators across every
// (session status x viewed-or-not x unread) combination. The spinner shows
// while a chat generates (even one you're viewing); the new-messages dot shows
// on a backgrounded chat with unseen output, but never while generating (the
// spinner wins) and never on the chat you're currently viewing.
describe("ChatSidebarSection status indicators", () => {
  const fadeIn = { pending: () => true, done: () => {} };

  beforeEach(() => {
    vi.clearAllMocks();
    mockConversations = [];
    mockProjects = [];
    mockApps = [];
    mockRuns = [];
    mockChatState.pathname = "/chat";
    mockChatState.sessionStatusById = {};
  });

  const cases: Array<{
    name: string;
    status?: string;
    current: boolean;
    unread: boolean;
    expectGenerating: boolean;
    expectUnread: boolean;
  }> = [
    {
      name: "idle, elsewhere, read",
      current: false,
      unread: false,
      expectGenerating: false,
      expectUnread: false,
    },
    {
      name: "streaming, elsewhere",
      status: "streaming",
      current: false,
      unread: false,
      expectGenerating: true,
      expectUnread: false,
    },
    {
      name: "submitted, elsewhere",
      status: "submitted",
      current: false,
      unread: false,
      expectGenerating: true,
      expectUnread: false,
    },
    {
      name: "streaming while viewing it",
      status: "streaming",
      current: true,
      unread: false,
      expectGenerating: true,
      expectUnread: false,
    },
    {
      name: "ready, elsewhere, unread",
      status: "ready",
      current: false,
      unread: true,
      expectGenerating: false,
      expectUnread: true,
    },
    {
      name: "generating wins over unread",
      status: "streaming",
      current: false,
      unread: true,
      expectGenerating: true,
      expectUnread: false,
    },
    {
      name: "unread suppressed on the viewed chat",
      status: "ready",
      current: true,
      unread: true,
      expectGenerating: false,
      expectUnread: false,
    },
  ];

  for (const {
    name,
    status,
    current,
    unread,
    expectGenerating,
    expectUnread,
  } of cases) {
    it(`renders the right indicator: ${name}`, () => {
      // `unread` is a server-derived field on the conversation row.
      mockConversations = [{ ...makeConv("c1", "Chat One"), unread }];
      mockChatState.pathname = current ? "/chat/c1" : "/chat";
      mockChatState.sessionStatusById = status ? { c1: status } : {};

      render(<ChatSidebarSection fadeIn={fadeIn} />);

      // Sanity: the row itself still renders (guards unrelated regressions).
      expect(screen.getByText("Chat One")).toBeInTheDocument();

      const generating = screen.queryByTestId(
        getChatItemGeneratingIndicatorTestId("c1"),
      );
      const unreadDot = screen.queryByTestId(
        getChatItemUnreadIndicatorTestId("c1"),
      );

      if (expectGenerating) {
        expect(generating).toBeInTheDocument();
      } else {
        expect(generating).not.toBeInTheDocument();
      }
      if (expectUnread) {
        expect(unreadDot).toBeInTheDocument();
      } else {
        expect(unreadDot).not.toBeInTheDocument();
      }
    });
  }
});
