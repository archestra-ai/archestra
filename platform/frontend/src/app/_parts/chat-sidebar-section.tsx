"use client";

import {
  getChatItemGeneratingIndicatorTestId,
  getChatItemUnreadIndicatorTestId,
} from "@archestra/shared";
import {
  AppWindow,
  CalendarClock,
  ChevronDown,
  Folder,
  Loader2,
  Lock,
  MessageCircle,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  RotateCw,
  Sparkles,
  Square,
  Trash2,
  UsersRound,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { ChatListSkeleton } from "@/app/_parts/chat-list-skeleton";
import { ConversationProjectActions } from "@/app/_parts/conversation-project-actions";
import { groupSidebarTasks } from "@/app/_parts/scheduled-run-sidebar.utils";
import { AgentIcon } from "@/components/agent-icon";
import { runActionConfirmCopy } from "@/components/agent-pages/agent-run-actions-copy";
import { useConversationActions } from "@/components/chat/conversation-actions";
import { RunStateIcon } from "@/components/chat/run-state-icon";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { IntentPrefetchLink } from "@/components/intent-prefetch-link";
import { NavLabel } from "@/components/kit/nav";
import { Spinner } from "@/components/kit/skeleton";
import { Tooltip as KitTooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import { ProjectBadgeButton } from "@/components/project-badge-button";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from "@/components/ui/sidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { TypingText } from "@/components/ui/typing-text";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import {
  SIDEBAR_PINNED_RUNS,
  SIDEBAR_RECENT_RUNS,
} from "@/lib/agent-runs-query-keys";
import {
  useCancelAgentRun,
  useDeleteAgentRun,
  useMyAgentRun,
  useMyAgentRuns,
  useUpdateAgentRun,
} from "@/lib/agent-runtime.query";
import {
  SIDEBAR_PINNED_APPS_QUERY,
  useApps,
  useOpenAppInChat,
  useOpenExternalAppInChat,
  usePinApp,
} from "@/lib/app.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useIsAuthenticated } from "@/lib/auth/use-is-authenticated";
import {
  getConversationDisplayTitle,
  getConversationShareTooltip,
} from "@/lib/chat/chat-utils";
import {
  useConversations,
  useGenerateConversationTitle,
  useUpdateConversation,
} from "@/lib/chat/chat.query";
import { conversationHref } from "@/lib/chat/conversation-href";
import { isActionAvailableForConversation } from "@/lib/chat/encrypted-chat";
import { useGlobalChat } from "@/lib/chat/global-chat.context";
import { groupConversationsByAge } from "@/lib/chat/group-conversations-by-date";
import { buildPinnedSidebarItems } from "@/lib/chat/pinned-sidebar-items";
import { useFeature } from "@/lib/config/config.query";
import type { Once } from "@/lib/hooks/use-once";
import { isNavigationPending, usePathname, useRouter } from "@/lib/navigation";
import {
  SIDEBAR_PINNED_PROJECTS_QUERY,
  useCreateProject,
  usePinProject,
  useProjects,
} from "@/lib/projects/projects.query";
import { cn } from "@/lib/utils/tailwind";

const DEFAULT_SIDEBAR_CHAT_SLOTS = 3;
const MAX_TITLE_LENGTH = 100;
// A title still typing in: it grows, so it is clipped rather than measured.
const TYPING_TITLE_CLASS = "min-w-0 flex-1 overflow-hidden whitespace-nowrap";

/**
 * The 16px leading icon of a row that has one (a run's state, a project's or
 * an app's icon). A plain chat has none: its title starts at the padding.
 */
function LeadingSlot({ children }: { children?: ReactNode }) {
  return (
    <span
      aria-hidden={children ? undefined : true}
      className="flex size-4 shrink-0 items-center justify-center"
    >
      {children}
    </span>
  );
}

/** A row's title, cut off with "…" and shown whole on hover when it is. */
function RowTitle({ children }: { children: string }) {
  return <Truncate className="flex-1">{children}</Truncate>;
}

function ChatListFadeIn({
  fadeIn,
  children,
}: {
  fadeIn: Once;
  children: ReactNode;
}) {
  // Capture once so regular re-renders don't drop the class mid-animation.
  const [className] = useState(() =>
    fadeIn.pending() ? "animate-in fade-in-0 duration-300" : "",
  );

  const { done } = fadeIn;
  useEffect(() => done(), [done]);

  return <div className={className}>{children}</div>;
}

/**
 * Loads a run list's next page once its last row scrolls into view, so the
 * sidebar scrolls through every run with no "More runs" control to aim for.
 *
 * Re-observes after each page lands: a page too short to fill the sidebar
 * leaves the row visible, and the next page follows on its own. A failed page
 * stops that loop and waits for a click, or the still-visible row would retry
 * the request back to back.
 */
function RunsPageSentinel({
  label,
  retryLabel,
  query,
}: {
  label: string;
  retryLabel: string;
  query: {
    isFetchingNextPage: boolean;
    isFetchNextPageError: boolean;
    fetchNextPage: () => unknown;
  };
}) {
  const ref = useRef<HTMLLIElement>(null);
  const { isFetchingNextPage, isFetchNextPageError, fetchNextPage } = query;

  useEffect(() => {
    const element = ref.current;
    if (isFetchingNextPage || isFetchNextPageError || !element) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void fetchNextPage();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [isFetchingNextPage, isFetchNextPageError, fetchNextPage]);

  if (isFetchNextPageError && !isFetchingNextPage) {
    return (
      <SidebarMenuSubItem ref={ref}>
        <SidebarMenuSubButton
          className="h-8 cursor-pointer text-sidebar-foreground/70"
          onClick={() => void fetchNextPage()}
        >
          <RotateCw />
          <span>{retryLabel}</span>
        </SidebarMenuSubButton>
      </SidebarMenuSubItem>
    );
  }

  return (
    <SidebarMenuSubItem
      ref={ref}
      role="status"
      aria-label={label}
      className="flex h-8 items-center justify-center text-sidebar-foreground/50"
    >
      <Loader2 aria-hidden className="size-3.5 animate-spin" />
    </SidebarMenuSubItem>
  );
}

/** Pinned rows in the main list before "Show more". */
const PINNED_SLOTS = 5;

function AISparkleIcon({ isAnimating = false }: { isAnimating?: boolean }) {
  return (
    <Sparkles
      className={`h-4 w-4 text-primary ${isAnimating ? "animate-pulse" : ""}`}
      aria-label="AI generated"
    />
  );
}

export function ChatSidebarSection({
  slots = DEFAULT_SIDEBAR_CHAT_SLOTS,
  flat = false,
  fadeIn,
  searchAction,
  show = "all",
}: {
  /** How many chats to show before the "More" affordance. */
  slots?: number;
  /** Render without the sub-menu indentation (used by the Chats tab). */
  flat?: boolean;
  /** One-shot latch so the list fades in only the first time it's shown this session. */
  fadeIn: Once;
  /** At the right end of the history's first label: chat search. */
  searchAction?: ReactNode;
  /**
   * `pinned` is a section of the main list: what the reader pinned, under a
   * label, and nothing when that is nothing. `recent` leaves the pinned out.
   */
  show?: "all" | "pinned" | "recent";
}) {
  const [allPinsShown, setAllPinsShown] = useState(false);
  const router = useRouter();
  const pathname = usePathname();
  const isAuthenticated = useIsAuthenticated();
  const { data: canReadConversation } = useHasPermissions({
    chat: ["read"],
  });
  const { data: conversations = [], isLoading } = useConversations({
    enabled: isAuthenticated && canReadConversation === true,
  });
  const runtimeEnabled = useFeature("agentRuntime") === true;
  const runsEnabled =
    isAuthenticated && canReadConversation === true && runtimeEnabled;
  const recentRunsQuery = useMyAgentRuns(runsEnabled, SIDEBAR_RECENT_RUNS);
  const pinnedRunsQuery = useMyAgentRuns(runsEnabled, SIDEBAR_PINNED_RUNS);
  const selectedRunId = pathname.startsWith("/chat/runs/")
    ? (pathname.split("/").at(-1) ?? "")
    : "";
  const selectedRunQuery = useMyAgentRun(
    selectedRunId,
    runsEnabled && !!selectedRunId,
  );
  const viewedRunRef = useRef({ pathname, run: selectedRunQuery.data });
  useEffect(() => {
    viewedRunRef.current = { pathname, run: selectedRunQuery.data };
  }, [pathname, selectedRunQuery.data]);
  const runs = [
    ...new Map(
      [
        ...(recentRunsQuery.data ?? []),
        ...(pinnedRunsQuery.data ?? []),
        ...(selectedRunQuery.data?.viewerRole === "owner"
          ? [selectedRunQuery.data]
          : []),
      ].map((run) => [run.taskId, run]),
    ).values(),
  ];
  const runsLoading = recentRunsQuery.isLoading;
  const updateRunMutation = useUpdateAgentRun();
  const cancelRunMutation = useCancelAgentRun();
  const deleteRunMutation = useDeleteAgentRun();
  const updateConversationMutation = useUpdateConversation();
  const createProjectMutation = useCreateProject();
  const generateTitleMutation = useGenerateConversationTitle();

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [editingRunId, setEditingRunId] = useState<string | null>(null);
  const [editingRunTitle, setEditingRunTitle] = useState("");
  const [stopRunId, setStopRunId] = useState<string | null>(null);
  const [deleteRunId, setDeleteRunId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const { data: canCreateProject } = useHasPermissions({
    project: ["create"],
  });
  const { data: canReadProjects } = useHasPermissions({
    project: ["read"],
  });

  // Conversations whose title should play the typing animation (shared via chat
  // context); generatingConversationIds drives the live "generating" spinner.
  const { animatingTitleIds, markTitleAnimating, generatingConversationIds } =
    useGlobalChat();

  const { isMobile, setOpenMobile } = useSidebar();

  const currentConversationId =
    conversations.find(
      (conversation) =>
        conversationHref(conversation).split("?")[0] === pathname,
    )?.id ??
    (pathname.startsWith("/chat/") && !pathname.startsWith("/chat/runs/")
      ? (pathname.split("/").at(-1) ?? null)
      : null);
  const currentRunTaskId = pathname.startsWith("/chat/runs/")
    ? (pathname.split("/").at(-1) ?? null)
    : null;

  const sidebarConversations = groupSidebarTasks(conversations);
  const recentUnpinnedChats = sidebarConversations.filter((c) => !c.pinnedAt);
  const recentUnpinnedRuns = runs.filter((run) => !run.pinnedAt);

  // /api/projects requires project:read; skip the fetch for roles without it
  // so the sidebar doesn't 403 (and toast) on every chat page. Only pinned
  // projects are asked for: the sidebar shows none of the others.
  const { data: pinnedProjectsData, isLoading: pinnedProjectsLoading } =
    useProjects({
      ...SIDEBAR_PINNED_PROJECTS_QUERY,
      enabled: canReadProjects === true,
    });
  const pinProjectMutation = usePinProject();
  const pinnedProjects = (pinnedProjectsData?.data ?? []).filter(
    (p) => p.pinnedAt,
  );
  // Pinned apps join the sidebar's Pinned section exactly like pinned projects.
  // useApps skips the request for roles without app:read. Only pinned apps
  // are asked for: the full list is far larger and the sidebar shows none of it.
  const { data: appsData, isLoading: pinnedAppsLoading } = useApps(
    SIDEBAR_PINNED_APPS_QUERY,
  );
  const pinAppMutation = usePinApp();
  const openAppMutation = useOpenAppInChat();
  const openExternalAppMutation = useOpenExternalAppInChat();
  const pinnedApps = (appsData?.data ?? []).filter((a) => a.pinnedAt);
  const pinnedItems = buildPinnedSidebarItems({
    chats: sidebarConversations,
    projects: pinnedProjects,
    apps: pinnedApps,
    runs,
  });
  // The Pinned list merges four sources and sorts them by pin time, so drawing
  // it before every source has answered makes rows pop in and reshuffle as the
  // slower ones land. The list keeps its skeleton until all of them have.
  const listLoading =
    isLoading ||
    runsLoading ||
    pinnedRunsQuery.isLoading ||
    pinnedProjectsLoading ||
    pinnedAppsLoading;

  useEffect(() => {
    if ((editingId || editingRunId) && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editingId, editingRunId]);

  // Rows are links: the browser follows them (new tab included), and a hover
  // or focus warms the route first. Clicking only has to close the mobile
  // sidebar.
  const handleConversationLinkClick = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };

  const handleStartEdit = (id: string, currentTitle: string | null) => {
    setEditingId(id);
    setEditingTitle(currentTitle || "");
  };

  const handleSaveEdit = async (id: string) => {
    if (!editingTitle.trim()) {
      setEditingId(null);
      setEditingTitle("");
      return;
    }

    try {
      await updateConversationMutation.mutateAsync({
        id,
        title: editingTitle.trim(),
      });
      setEditingId(null);
      setEditingTitle("");
    } catch {
      // Error is handled by the mutation's onError callback
      // Keep editing state so user can retry
    }
  };

  const handleCancelEdit = () => {
    setEditingId(null);
    setEditingTitle("");
  };

  const handleSaveRunTitle = async (taskId: string) => {
    const title = editingRunTitle.trim();
    if (!title) {
      setEditingRunId(null);
      setEditingRunTitle("");
      return;
    }
    try {
      await updateRunMutation.mutateAsync({ taskId, title });
      setEditingRunId(null);
      setEditingRunTitle("");
    } catch {
      // Error is handled by the mutation's onError callback.
    }
  };

  const handleRegenerateTitle = (id: string) => {
    // Close edit mode
    setEditingId(null);
    setEditingTitle("");
    // Regenerate the title
    generateTitleMutation.mutate(
      { id, regenerate: true },
      {
        onSuccess: (data) => {
          if (data) markTitleAnimating(id);
        },
      },
    );
  };

  const handleToggleRunPin = (taskId: string, isPinned: boolean) => {
    updateRunMutation.mutate({
      taskId,
      pinnedAt: isPinned ? null : new Date().toISOString(),
    });
  };

  const handleChangeRunProject = async (
    taskId: string,
    projectId: string | null,
  ) => {
    try {
      await updateRunMutation.mutateAsync({ taskId, projectId });
      setOpenMenuId(null);
    } catch {
      // Error is handled by the mutation's onError callback.
    }
  };

  const handleSelectProject = (id: string) => {
    if (isMobile) {
      setOpenMobile(false);
    }
    router.push(`/projects/${id}`);
  };

  const handleUnpinProject = (id: string) => {
    pinProjectMutation.mutate({ id, pinned: false });
  };

  // Opening a pinned app is the card's canonical open action: seed a chat with
  // the app rendered and navigate to it.
  const handleSelectApp = async (appItem: (typeof pinnedApps)[number]) => {
    if (isMobile) {
      setOpenMobile(false);
    }
    const result =
      appItem.source === "owned"
        ? await openAppMutation.mutateAsync(appItem.id)
        : await openExternalAppMutation.mutateAsync({
            mcpServerId: appItem.mcpServerId,
            resourceUri: appItem.resourceUri,
          });
    if (result?.conversationId) {
      router.push(`/chat/${result.conversationId}`);
    }
  };

  const handleUnpinApp = (appItem: (typeof pinnedApps)[number]) => {
    pinAppMutation.mutate({
      pinned: false,
      target:
        appItem.source === "owned"
          ? { source: "owned", appId: appItem.id }
          : {
              source: "external",
              mcpServerId: appItem.mcpServerId,
              resourceUri: appItem.resourceUri,
              toolName: appItem.toolName,
            },
    });
  };

  const openConversationSearch = () => {
    window.dispatchEvent(new CustomEvent("open-conversation-search"));
  };

  const renderConversationItem = (conv: (typeof conversations)[number]) => {
    if (conv.scheduledRun) {
      const activeTriggerId = conversations.find(
        (c) => c.id === currentConversationId,
      )?.scheduledRun?.triggerId;
      return (
        <SidebarMenuSubItem key={conv.scheduledRun.triggerId}>
          <div
            className={cn(
              "flex items-center justify-between w-full gap-2 rounded-md pr-2 hover:bg-sidebar-accent focus-within:bg-sidebar-accent",
              activeTriggerId === conv.scheduledRun.triggerId &&
                "bg-sidebar-accent",
            )}
          >
            <SidebarMenuButton
              asChild
              isActive={activeTriggerId === conv.scheduledRun.triggerId}
              title={conv.scheduledRun.scheduleName}
              className="cursor-pointer flex-1 min-w-0"
            >
              <IntentPrefetchLink
                href={conversationHref(conv)}
                onClick={handleConversationLinkClick}
              >
                <LeadingSlot>
                  <CalendarClock
                    className="size-3.5 shrink-0"
                    aria-label="Scheduled task"
                  />
                </LeadingSlot>
                <RowTitle>{conv.scheduledRun.scheduleName}</RowTitle>
              </IntentPrefetchLink>
            </SidebarMenuButton>
            {conv.projectId && conv.projectName && (
              <ProjectBadgeButton
                projectId={conv.projectId}
                projectName={conv.projectName}
                projectIcon={conv.projectIcon}
                compact
                onNavigate={(projectId) => {
                  if (isMobile) setOpenMobile(false);
                  router.push(`/projects/${projectId}`);
                }}
              />
            )}
          </div>
        </SidebarMenuSubItem>
      );
    }
    const isCurrentConversation = currentConversationId === conv.id;
    const isGenerating = generatingConversationIds.has(conv.id);
    // `unread` is server-derived (lastMessageAt > lastReadAt). Suppressed on the
    // chat you're viewing (its read marker is being updated) and while it is
    // actively generating (the spinner wins).
    const isUnread =
      !isGenerating && !isCurrentConversation && conv.unread === true;
    const displayTitle = getConversationDisplayTitle(conv.title, conv.messages);
    const hasRecentlyGeneratedTitle = animatingTitleIds.has(conv.id);
    const isRegenerating =
      generateTitleMutation.isPending &&
      generateTitleMutation.variables?.id === conv.id;
    const isMenuOpen = openMenuId === conv.id;
    // Export is open to every reader, so the menu always has something.
    const showChatMenu = editingId !== conv.id;
    // AI title generation is rejected for encrypted chats (the server would
    // have to read encrypted messages), so hide both regenerate affordances.
    const canRegenerateTitle = isActionAvailableForConversation(
      conv,
      "generateTitle",
    );
    // After the title, in this order: what the chat is (encrypted, shared),
    // a title being written, then its state (running or unread).
    const marks = [
      conv.encryptedChat && (
        <KitTooltip key="encrypted" content="Encrypted chat">
          <Lock
            role="img"
            aria-label="Encrypted"
            className="size-4 shrink-0 text-muted-foreground"
          />
        </KitTooltip>
      ),
      conv.share && (
        <KitTooltip
          key="shared"
          content={getConversationShareTooltip(conv.share.visibility)}
        >
          <UsersRound
            role="img"
            aria-label="Shared"
            className="size-4 shrink-0 text-muted-foreground"
          />
        </KitTooltip>
      ),
      (hasRecentlyGeneratedTitle || isRegenerating) && (
        <AISparkleIcon key="sparkle" isAnimating />
      ),
      isGenerating && (
        <KitTooltip key="running" content="Running">
          <span
            role="img"
            aria-label="Running"
            data-testid={getChatItemGeneratingIndicatorTestId(conv.id)}
            className="flex size-4 shrink-0 items-center justify-center"
          >
            <Spinner className="size-3" />
          </span>
        </KitTooltip>
      ),
      isUnread && (
        <KitTooltip key="unread" content="Unread">
          <span
            role="img"
            aria-label="Unread"
            data-testid={getChatItemUnreadIndicatorTestId(conv.id)}
            className="flex size-4 shrink-0 items-center justify-center"
          >
            <span className="size-2 rounded-full bg-muted-foreground" />
          </span>
        </KitTooltip>
      ),
    ].filter(Boolean);

    return (
      <SidebarMenuSubItem key={conv.id}>
        <div
          className={cn(
            "relative flex items-center justify-between w-full gap-2 rounded-md pr-2 hover:bg-sidebar-accent focus-within:bg-sidebar-accent",
            isCurrentConversation && "bg-sidebar-accent",
            // The menu trigger sits inside the row highlight; reserve its
            // gutter only while the trigger is visible.
            showChatMenu && "hover:pr-7 focus-within:pr-7",
            showChatMenu && isMenuOpen && "pr-7",
          )}
        >
          {editingId === conv.id ? (
            <div className="flex items-center gap-1 flex-1">
              <Input
                ref={inputRef}
                aria-label="Conversation title"
                value={editingTitle}
                onChange={(e) => setEditingTitle(e.target.value)}
                onBlur={() => handleSaveEdit(conv.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    handleSaveEdit(conv.id);
                  } else if (e.key === "Escape") {
                    handleCancelEdit();
                  }
                }}
                onClick={(e) => e.stopPropagation()}
                className="h-7 text-sm flex-1"
              />
              {canRegenerateTitle && (
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        aria-label="Regenerate title"
                        size="icon-sm"
                        variant="ghost"
                        onMouseDown={(e) => {
                          // Prevent input blur from triggering handleSaveEdit
                          e.preventDefault();
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRegenerateTitle(conv.id);
                        }}
                        disabled={generateTitleMutation.isPending}
                        className="h-7 w-7 shrink-0"
                      >
                        <AISparkleIcon
                          isAnimating={generateTitleMutation.isPending}
                        />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="top">
                      Regenerate title with AI
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              )}
            </div>
          ) : (
            <SidebarMenuButton
              asChild
              isActive={isCurrentConversation}
              className="cursor-pointer flex-1 justify-between"
            >
              <IntentPrefetchLink
                href={conversationHref(conv)}
                onClick={handleConversationLinkClick}
              >
                {/* No leading icon: the title starts at the row's padding,
                    and its marks follow it. Among pinned projects and apps,
                    which have one, a chat has its own. */}
                <span className="flex items-center gap-2 min-w-0 flex-1">
                  {show === "pinned" && (
                    <LeadingSlot>
                      <MessageCircle className="size-3.5 shrink-0 text-muted-foreground" />
                    </LeadingSlot>
                  )}
                  {isRegenerating ? (
                    <span
                      key="regenerating"
                      className="text-muted-foreground text-sm truncate"
                    >
                      Generating...
                    </span>
                  ) : hasRecentlyGeneratedTitle ? (
                    <span key="typing" className={TYPING_TITLE_CLASS}>
                      <TypingText
                        text={
                          displayTitle.length > MAX_TITLE_LENGTH
                            ? `${displayTitle.slice(0, MAX_TITLE_LENGTH)}...`
                            : displayTitle
                        }
                        typingSpeed={35}
                        showCursor
                        cursorClassName="bg-primary"
                      />
                    </span>
                  ) : (
                    <Truncate className="min-w-0">{displayTitle}</Truncate>
                  )}
                  {marks}
                </span>
              </IntentPrefetchLink>
            </SidebarMenuButton>
          )}
          {editingId !== conv.id && conv.projectId && conv.projectName && (
            <ProjectBadgeButton
              projectId={conv.projectId}
              projectName={conv.projectName}
              projectIcon={conv.projectIcon}
              compact
              onNavigate={(projectId) => {
                if (isMobile) setOpenMobile(false);
                router.push(`/projects/${projectId}`);
              }}
            />
          )}
          {showChatMenu && (
            <ConversationRowMenu
              conversation={conv}
              open={isMenuOpen}
              onOpenChange={(open) => setOpenMenuId(open ? conv.id : null)}
              onRename={() => handleStartEdit(conv.id, displayTitle)}
              triggerClassName={cn(
                "right-1",
                isMenuOpen
                  ? "opacity-100"
                  : "opacity-0 group-hover/menu-sub-item:opacity-100 focus-visible:opacity-100",
              )}
            />
          )}
        </div>
      </SidebarMenuSubItem>
    );
  };

  const renderRunItem = (run: (typeof runs)[number]) => {
    const active =
      currentRunTaskId === run.sessionId || currentRunTaskId === run.taskId;
    const menuKey = `run:${run.taskId}`;
    const isMenuOpen = openMenuId === menuKey;
    const isEditing = editingRunId === run.taskId;
    const live = run.endedAt === null;
    const isPinned = !!run.pinnedAt;
    return (
      <SidebarMenuSubItem key={menuKey}>
        <div
          className={cn(
            "relative flex w-full items-center justify-between gap-1 rounded-md hover:bg-sidebar-accent focus-within:bg-sidebar-accent",
            active && "bg-sidebar-accent",
            // The menu trigger sits inside the row highlight; reserve its
            // gutter only while the trigger is visible.
            !isEditing && "hover:pr-7 focus-within:pr-7",
            !isEditing && isMenuOpen && "pr-7",
          )}
        >
          {isEditing ? (
            <Input
              ref={inputRef}
              aria-label="Run title"
              value={editingRunTitle}
              onChange={(event) => setEditingRunTitle(event.target.value)}
              onBlur={() => handleSaveRunTitle(run.taskId)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  handleSaveRunTitle(run.taskId);
                } else if (event.key === "Escape") {
                  setEditingRunId(null);
                  setEditingRunTitle("");
                }
              }}
              className="h-7 flex-1 text-sm"
            />
          ) : (
            <SidebarMenuButton
              onClick={() => {
                if (isMobile) setOpenMobile(false);
                router.push(`/chat/runs/${run.sessionId ?? run.taskId}`);
              }}
              isActive={active}
              className="cursor-pointer flex-1"
            >
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <LeadingSlot>
                  <RunStateIcon
                    state={run.state}
                    attentionState={run.attentionState}
                    startedAt={run.startedAt}
                    endedAt={run.endedAt}
                    hardDeadlineAt={run.hardDeadlineAt}
                    lastModelActivityAt={run.lastModelActivityAt}
                    className="size-3.5"
                  />
                </LeadingSlot>
                <RowTitle>{run.title}</RowTitle>
              </span>
            </SidebarMenuButton>
          )}
          {!isEditing && run.projectId && run.projectName && (
            <ProjectBadgeButton
              projectId={run.projectId}
              projectName={run.projectName}
              projectIcon={run.projectIcon}
              compact
              onNavigate={(projectId) => {
                if (isMobile) setOpenMobile(false);
                router.push(`/projects/${projectId}`);
              }}
            />
          )}
          {!isEditing && (
            <DropdownMenu
              open={isMenuOpen}
              onOpenChange={(open) => setOpenMenuId(open ? menuKey : null)}
            >
              <DropdownMenuTrigger asChild>
                <UnstyledButton
                  type="button"
                  aria-label="Run actions"
                  className={cn(
                    "absolute right-1 top-1/2 -translate-y-1/2 transition-opacity",
                    isMenuOpen
                      ? "opacity-100"
                      : "opacity-0 group-hover/menu-sub-item:opacity-100 focus-visible:opacity-100",
                  )}
                >
                  <MoreHorizontal className="size-4" />
                </UnstyledButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" side="right">
                <DropdownMenuItem
                  onClick={() => handleToggleRunPin(run.taskId, isPinned)}
                >
                  {isPinned ? (
                    <>
                      <PinOff className="mr-2 size-4" />
                      Unpin
                    </>
                  ) : (
                    <>
                      <Pin className="mr-2 size-4" />
                      Pin
                    </>
                  )}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    setEditingRunId(run.taskId);
                    setEditingRunTitle(run.title);
                  }}
                >
                  <Pencil className="mr-2 size-4" />
                  Rename
                </DropdownMenuItem>
                {canReadProjects === true && (
                  <ConversationProjectActions
                    projectId={run.projectId}
                    isPending={
                      updateRunMutation.isPending ||
                      createProjectMutation.isPending
                    }
                    onCreateProject={
                      canCreateProject === true
                        ? async (name) => {
                            const project =
                              await createProjectMutation.mutateAsync({ name });
                            if (project)
                              await handleChangeRunProject(
                                run.taskId,
                                project.id,
                              );
                          }
                        : undefined
                    }
                    onProjectChange={(projectId) =>
                      handleChangeRunProject(run.taskId, projectId)
                    }
                  />
                )}
                {live ? (
                  <DropdownMenuItem onClick={() => setStopRunId(run.taskId)}>
                    <Square className="mr-2 size-4" />
                    Stop
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem
                    className="text-destructive focus:text-destructive"
                    onClick={() => setDeleteRunId(run.taskId)}
                  >
                    <Trash2 className="mr-2 size-4" />
                    Delete
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </SidebarMenuSubItem>
    );
  };

  const renderProjectItem = (project: (typeof pinnedProjects)[number]) => {
    const isActive = pathname === `/projects/${project.id}`;
    const menuKey = `project:${project.id}`;
    const isMenuOpen = openMenuId === menuKey;

    return (
      <SidebarMenuSubItem key={menuKey}>
        <div
          className={cn(
            "relative flex w-full items-center justify-between gap-1 rounded-md hover:bg-sidebar-accent focus-within:bg-sidebar-accent",
            isActive && "bg-sidebar-accent",
            // The menu trigger sits inside the row highlight; reserve its
            // gutter only while the trigger is visible.
            "hover:pr-7 focus-within:pr-7",
            isMenuOpen && "pr-7",
          )}
        >
          <SidebarMenuButton
            onClick={() => handleSelectProject(project.id)}
            isActive={isActive}
            className="cursor-pointer flex-1 justify-between"
          >
            <span className="flex items-center gap-2 min-w-0 flex-1">
              <LeadingSlot>
                {project.icon ? (
                  <AgentIcon
                    icon={project.icon}
                    fallbackType="project"
                    size={14}
                  />
                ) : (
                  <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                )}
              </LeadingSlot>
              <RowTitle>{project.name}</RowTitle>
            </span>
          </SidebarMenuButton>
          {/* Sibling of the row button: interactive controls must not nest, and
              the menu trigger must be a real button rather than a bare svg. */}
          <DropdownMenu
            open={isMenuOpen}
            onOpenChange={(open) => setOpenMenuId(open ? menuKey : null)}
          >
            <DropdownMenuTrigger asChild>
              <UnstyledButton
                type="button"
                aria-label="Project actions"
                className={cn(
                  "absolute right-1 top-1/2 -translate-y-1/2 transition-opacity",
                  isMenuOpen
                    ? "opacity-100"
                    : "opacity-0 group-hover/menu-sub-item:opacity-100 focus-visible:opacity-100",
                )}
              >
                <MoreHorizontal className="h-4 w-4 p-0" />
              </UnstyledButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" side="right">
              <DropdownMenuItem
                onClick={(e) => {
                  e.stopPropagation();
                  handleUnpinProject(project.id);
                }}
              >
                <PinOff className="h-4 w-4 mr-2" />
                Unpin
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </SidebarMenuSubItem>
    );
  };

  // Mirrors renderProjectItem: an icon + name row that opens the app, with an
  // Unpin action in its overflow menu. Apps have no stable route, so no active
  // state.
  const renderAppItem = (appItem: (typeof pinnedApps)[number]) => {
    const menuKey =
      appItem.source === "owned"
        ? `app:${appItem.id}`
        : `app:${appItem.mcpServerId}:${appItem.resourceUri}`;
    const isMenuOpen = openMenuId === menuKey;

    return (
      <SidebarMenuSubItem key={menuKey}>
        <div
          className={cn(
            "relative flex w-full items-center justify-between gap-1 rounded-md hover:bg-sidebar-accent focus-within:bg-sidebar-accent",
            // The menu trigger sits inside the row highlight; reserve its
            // gutter only while the trigger is visible.
            "hover:pr-7 focus-within:pr-7",
            isMenuOpen && "pr-7",
          )}
        >
          <SidebarMenuButton
            onClick={() => handleSelectApp(appItem)}
            className="cursor-pointer flex-1 justify-between"
          >
            <span className="flex items-center gap-2 min-w-0 flex-1">
              {/* The app's own icon for an owned app, its backing MCP server's
                  registry icon for an external one — matching the app's card on
                  the Apps page, down to the glyph each kind falls back to. */}
              <LeadingSlot>
                <McpCatalogIcon
                  icon={appItem.iconUrl ?? appItem.icon}
                  size={14}
                  fallback={appItem.source === "owned" ? AppWindow : undefined}
                />
              </LeadingSlot>
              <RowTitle>{appItem.name}</RowTitle>
            </span>
          </SidebarMenuButton>
          {/* Sibling of the row button: interactive controls must not nest, and
              the menu trigger must be a real button rather than a bare svg. */}
          <DropdownMenu
            open={isMenuOpen}
            onOpenChange={(open) => setOpenMenuId(open ? menuKey : null)}
          >
            <DropdownMenuTrigger asChild>
              <UnstyledButton
                type="button"
                aria-label="App actions"
                className={cn(
                  "absolute right-1 top-1/2 -translate-y-1/2 transition-opacity",
                  isMenuOpen
                    ? "opacity-100"
                    : "opacity-0 group-hover/menu-sub-item:opacity-100 focus-visible:opacity-100",
                )}
              >
                <MoreHorizontal className="h-4 w-4 p-0" />
              </UnstyledButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" side="right">
              <DropdownMenuItem
                onClick={(e) => {
                  e.stopPropagation();
                  handleUnpinApp(appItem);
                }}
              >
                <PinOff className="h-4 w-4 mr-2" />
                Unpin
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </SidebarMenuSubItem>
    );
  };

  if (
    show === "all" &&
    !listLoading &&
    conversations.length === 0 &&
    runs.length === 0 &&
    pinnedProjects.length === 0 &&
    pinnedApps.length === 0
  ) {
    return null;
  }

  if (show === "pinned" && (listLoading || pinnedItems.length === 0)) {
    return null;
  }
  if (
    show === "recent" &&
    !listLoading &&
    recentUnpinnedChats.length + recentUnpinnedRuns.length === 0
  ) {
    return (
      <p className="px-2 py-1 text-sm text-muted-foreground">No past chats</p>
    );
  }
  const shownPins =
    show === "recent"
      ? []
      : show === "pinned" && !allPinsShown
        ? pinnedItems.slice(0, PINNED_SLOTS)
        : pinnedItems;
  const hiddenPins =
    show === "pinned" ? pinnedItems.length - shownPins.length : 0;

  const subClass = flat
    ? // The flat list lines up with the nav rows above it: no indent and
      // none of the sub-list's 1px nudge.
      "mx-0 translate-x-0 border-l-0 px-0 py-0"
    : "mx-0 ml-3.5 px-0 pl-2.5";
  const recentItems = [
    ...recentUnpinnedChats.slice(0, slots).map((item) => ({
      kind: "conversation" as const,
      item,
      timestamp: item.lastMessageAt,
    })),
    ...recentUnpinnedRuns.map((item) => ({
      kind: "run" as const,
      item,
      timestamp: item.stateChangedAt ?? item.startedAt,
    })),
  ].sort(
    (left, right) =>
      new Date(right.timestamp).getTime() - new Date(left.timestamp).getTime(),
  );
  // Every loaded run remains visible; only conversations consume chat slots.
  const showMore = recentUnpinnedChats.length > slots;

  // The list arrives sorted by lastMessageAt desc, so grouping the visible
  // slice by the same timestamp yields contiguous age sections.
  const recentChatGroups = groupConversationsByAge(
    recentItems,
    (entry) => entry.timestamp,
  );

  return (
    <>
      {listLoading ? (
        <ChatListSkeleton subClass={subClass} />
      ) : (
        <ChatListFadeIn fadeIn={fadeIn}>
          {/* Pinned rows come first, with no heading: each one's pin
              control already says what they are. */}
          {shownPins.length > 0 && (
            <section aria-label="Pinned">
              {show === "pinned" && <NavLabel>Pinned</NavLabel>}
              <SidebarGroup className="p-0">
                <SidebarGroupContent>
                  <SidebarMenu>
                    <SidebarMenuItem>
                      <SidebarMenuSub className={subClass}>
                        {shownPins.map((it) =>
                          it.type === "chat"
                            ? renderConversationItem(it.item)
                            : it.type === "project"
                              ? renderProjectItem(it.item)
                              : it.type === "app"
                                ? renderAppItem(it.item)
                                : renderRunItem(it.item),
                        )}
                        {hiddenPins > 0 && (
                          <SidebarMenuSubItem>
                            <SidebarMenuSubButton
                              asChild
                              className="w-full h-8 cursor-pointer text-sidebar-foreground/70"
                            >
                              <UnstyledButton
                                type="button"
                                onClick={() => setAllPinsShown(true)}
                              >
                                <LeadingSlot>
                                  <MoreHorizontal />
                                </LeadingSlot>
                                <span>{`Show ${hiddenPins} more`}</span>
                              </UnstyledButton>
                            </SidebarMenuSubButton>
                          </SidebarMenuSubItem>
                        )}
                        {hiddenPins === 0 && pinnedRunsQuery.hasNextPage && (
                          <RunsPageSentinel
                            label="Loading more pinned runs"
                            retryLabel="Retry loading pinned runs"
                            query={pinnedRunsQuery}
                          />
                        )}
                      </SidebarMenuSub>
                    </SidebarMenuItem>
                  </SidebarMenu>
                </SidebarGroupContent>
              </SidebarGroup>
            </section>
          )}

          {(show === "pinned" ? [] : recentChatGroups).map(
            (group, groupIndex) => (
              <CollapsibleSidebarGroup
                key={group.label}
                label={group.label}
                // The first label opens the list when nothing is pinned.
                first={shownPins.length === 0 && groupIndex === 0}
                action={groupIndex === 0 ? searchAction : undefined}
              >
                <SidebarGroupContent>
                  <SidebarMenu>
                    <SidebarMenuItem>
                      <SidebarMenuSub className={subClass}>
                        {group.chats.map((entry) =>
                          entry.kind === "conversation"
                            ? renderConversationItem(entry.item)
                            : renderRunItem(entry.item),
                        )}
                        {showMore &&
                          groupIndex === recentChatGroups.length - 1 && (
                            <SidebarMenuSubItem>
                              <SidebarMenuSubButton
                                className="h-8 cursor-pointer text-sidebar-foreground/70"
                                onClick={openConversationSearch}
                              >
                                <LeadingSlot>
                                  <MoreHorizontal />
                                </LeadingSlot>
                                <span>More</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                          )}
                        {recentRunsQuery.hasNextPage &&
                          groupIndex === recentChatGroups.length - 1 && (
                            <RunsPageSentinel
                              label="Loading more runs"
                              retryLabel="Retry loading runs"
                              query={recentRunsQuery}
                            />
                          )}
                      </SidebarMenuSub>
                    </SidebarMenuItem>
                  </SidebarMenu>
                </SidebarGroupContent>
              </CollapsibleSidebarGroup>
            ),
          )}
        </ChatListFadeIn>
      )}

      <DeleteConfirmDialog
        open={stopRunId !== null}
        onOpenChange={(open) => !open && setStopRunId(null)}
        {...runActionConfirmCopy({ action: "stop", count: 1 })}
        isPending={cancelRunMutation.isPending}
        pendingLabel="Stopping…"
        onConfirm={() => {
          if (!stopRunId) return;
          cancelRunMutation.mutate(stopRunId, {
            onSuccess: () =>
              setStopRunId((current) =>
                current === stopRunId ? null : current,
              ),
          });
        }}
      />

      <DeleteConfirmDialog
        open={deleteRunId !== null}
        onOpenChange={(open) => !open && setDeleteRunId(null)}
        {...runActionConfirmCopy({ action: "delete", count: 1 })}
        isPending={deleteRunMutation.isPending}
        pendingLabel="Deleting…"
        onConfirm={() => {
          if (!deleteRunId) return;
          const taskId = deleteRunId;
          const sessionId = runs.find(
            (run) => run.taskId === taskId,
          )?.sessionId;
          void deleteRunMutation.mutateAsync(taskId).then(
            () => {
              const currentPath = window.location.pathname;
              const viewedRun = viewedRunRef.current;
              const viewingDeletedRun =
                viewedRun.pathname === currentPath &&
                (viewedRun.run?.taskId === taskId ||
                  (sessionId && viewedRun.run?.sessionId === sessionId));
              if (
                !isNavigationPending() &&
                (currentPath === `/chat/runs/${taskId}` ||
                  (sessionId && currentPath === `/chat/runs/${sessionId}`) ||
                  viewingDeletedRun)
              ) {
                router.push("/chat");
              }
              setDeleteRunId((current) =>
                current === taskId ? null : current,
              );
            },
            () => undefined,
          );
        }}
      />
    </>
  );
}

/**
 * A history bucket under its 12px muted label: 16px above the label, 4px
 * below it. The label folds the bucket away.
 */
function CollapsibleSidebarGroup({
  label,
  first,
  action,
  children,
}: {
  label: string;
  /** Nothing above it in the list, so no space either. */
  first: boolean;
  /** Right-aligned on the label's row, e.g. chat search. */
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Collapsible defaultOpen asChild>
      <SidebarGroup className={cn("p-0", !first && "pt-4")}>
        <SidebarGroupLabel
          role="heading"
          aria-level={2}
          className={cn("relative mb-1 h-4 px-0", action && "pr-7")}
        >
          <CollapsibleTrigger asChild>
            <UnstyledButton
              type="button"
              className="group/section flex h-4 min-w-0 flex-1 items-center gap-1 rounded-sm px-2 text-xs font-normal text-muted-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
            >
              <span>{label}</span>
              <ChevronDown
                aria-hidden
                className="size-3 opacity-0 transition-opacity group-hover/section:opacity-100 group-focus-visible/section:opacity-100 group-data-[state=closed]/section:-rotate-90"
              />
            </UnstyledButton>
          </CollapsibleTrigger>
          {action}
        </SidebarGroupLabel>
        <CollapsibleContent>{children}</CollapsibleContent>
      </SidebarGroup>
    </Collapsible>
  );
}

/** The shared chat actions behind a row's "more" button. */
function ConversationRowMenu({
  conversation,
  open,
  onOpenChange,
  onRename,
  triggerClassName,
}: {
  conversation: Parameters<typeof useConversationActions>[0]["conversation"];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRename: () => void;
  triggerClassName: string;
}) {
  const { items, dialogs } = useConversationActions({
    conversation,
    onRename,
  });
  return (
    <>
      {/* Absolute so the trigger never permanently narrows the title. */}
      <DropdownMenu open={open} onOpenChange={onOpenChange}>
        <DropdownMenuTrigger asChild>
          {/* A real button: ARIA menu attributes are not valid on a bare
              <svg>, and an svg is not keyboard-operable. */}
          <UnstyledButton
            type="button"
            aria-label="Chat actions"
            className={cn(
              "absolute top-1/2 -translate-y-1/2 transition-opacity",
              triggerClassName,
            )}
            onClick={(e) => e.stopPropagation()}
          >
            <MoreHorizontal className="h-4 w-4 p-0" />
          </UnstyledButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="right">
          {items}
        </DropdownMenuContent>
      </DropdownMenu>
      {dialogs}
    </>
  );
}
