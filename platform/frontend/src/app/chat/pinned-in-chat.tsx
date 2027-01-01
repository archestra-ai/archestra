import { AppWindow, Folder, MessageCircle, PinOff } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { groupSidebarTasks } from "@/app/_parts/scheduled-run-sidebar.utils";
import { AgentIcon } from "@/components/agent-icon";
import { RunStateIcon } from "@/components/chat/run-state-icon";
import { Button } from "@/components/kit/button";
import {
  ROW_ACTION_CLASS,
  RowList,
  RowListItem,
} from "@/components/kit/row-list";
import { SmallTile, SmallTileGrid } from "@/components/kit/tile";
import { Tooltip } from "@/components/kit/tooltip";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import { Version } from "@/components/version";
import { SIDEBAR_PINNED_RUNS } from "@/lib/agent-runs-query-keys";
import { useMyAgentRuns, useUpdateAgentRun } from "@/lib/agent-runtime.query";
import {
  type PinAppTarget,
  SIDEBAR_PINNED_APPS_QUERY,
  useApps,
  useOpenAppInChat,
  useOpenExternalAppInChat,
  usePinApp,
} from "@/lib/app.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { getConversationDisplayTitle } from "@/lib/chat/chat-utils";
import { useConversations, usePinConversation } from "@/lib/chat/chat.query";
import { conversationHref } from "@/lib/chat/conversation-href";
import { buildPinnedSidebarItems } from "@/lib/chat/pinned-sidebar-items";
import { useFeature } from "@/lib/config/config.query";
import { useRouter } from "@/lib/navigation";
import {
  SIDEBAR_PINNED_PROJECTS_QUERY,
  usePinProject,
  useProjects,
} from "@/lib/projects/projects.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";

/**
 * What the reader pinned, under the new chat's composer, the last pinned
 * first: apps and projects as small cards, chats and runs as rows. Nothing
 * when nothing is pinned.
 */
export function PinnedInChat() {
  const items = usePinnedItems();
  const headingId = useId();
  const [allShown, setAllShown] = useState(false);
  if (items.length === 0) return null;
  const cards = items.filter((item) => item.shape === "card");
  const rows = items.filter((item) => item.shape === "row");
  const shownCards = allShown ? cards : cards.slice(0, FIRST_CARDS);
  const shownRows = allShown ? rows : rows.slice(0, FIRST_ROWS);
  const hidden = items.length - shownCards.length - shownRows.length;
  return (
    <section
      aria-labelledby={headingId}
      data-pinned-in-chat
      className="flex flex-col gap-3 pt-8"
      // Left out of the composer's move to the foot of a started chat.
      style={{ viewTransitionName: "chat-pinned" }}
    >
      <h2 id={headingId} className="text-base font-medium text-strong">
        Pinned
      </h2>
      {shownCards.length > 0 && (
        <SmallTileGrid>
          {shownCards.map((item) => (
            <SmallTile
              key={item.key}
              icon={item.icon}
              title={item.title}
              href={item.href}
              onOpen={item.onOpen}
              action={<UnpinButton item={item} />}
            />
          ))}
        </SmallTileGrid>
      )}
      {shownRows.length > 0 && (
        <RowList>
          {shownRows.map((item) => (
            <RowListItem
              key={item.key}
              icon={item.icon}
              title={item.title}
              href={item.href}
              trailing={
                <>
                  <UnpinButton item={item} className={ROW_ACTION_CLASS} />
                  {item.usedAt && (
                    <span className="text-xs text-muted-foreground">
                      {formatRelativeTimeFromNow(item.usedAt, { strict: true })}
                    </span>
                  )}
                </>
              }
            />
          ))}
        </RowList>
      )}
      {hidden > 0 && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="self-start"
          onClick={() => setAllShown(true)}
        >
          {`Show ${hidden} more`}
        </Button>
      )}
      <div className="p-4 text-center">
        <Version inline />
      </div>
    </section>
  );
}

/** How pinning names an app: its own id, or its place on an MCP server. */
function pinAppTarget(app: ListedApp): PinAppTarget {
  return app.source === "owned"
    ? { source: "owned", appId: app.id }
    : {
        source: "external",
        mcpServerId: app.mcpServerId,
        resourceUri: app.resourceUri,
        toolName: app.toolName,
      };
}

// === Internal helpers

type ListedApp = NonNullable<
  ReturnType<typeof useApps>["data"]
>["data"][number];

/** One row of cards at the composer's width. */
const FIRST_CARDS = 6;
const FIRST_ROWS = 4;

interface PinnedItem {
  key: string;
  shape: "card" | "row";
  title: string;
  icon: ReactNode;
  href?: string;
  onOpen?: () => void;
  onUnpin: () => void;
  usedAt?: string | null;
}

function UnpinButton({
  item,
  className,
}: {
  item: PinnedItem;
  className?: string;
}) {
  return (
    <Tooltip content="Unpin">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        icon
        aria-label={`Unpin ${item.title}`}
        className={className}
        onClick={item.onUnpin}
      >
        <PinOff />
      </Button>
    </Tooltip>
  );
}

function usePinnedItems(): PinnedItem[] {
  const router = useRouter();
  const { data: canReadChats } = useHasPermissions({ chat: ["read"] });
  const { data: canReadProjects } = useHasPermissions({ project: ["read"] });
  const runtimeEnabled = useFeature("agentRuntime") === true;
  const chats = useConversations({ enabled: canReadChats === true });
  const runs = useMyAgentRuns(
    canReadChats === true && runtimeEnabled,
    SIDEBAR_PINNED_RUNS,
  );
  const projects = useProjects({
    ...SIDEBAR_PINNED_PROJECTS_QUERY,
    enabled: canReadProjects === true,
  });
  const apps = useApps(SIDEBAR_PINNED_APPS_QUERY);

  const unpinChat = usePinConversation();
  const updateRun = useUpdateAgentRun();
  const unpinProject = usePinProject();
  const unpinApp = usePinApp();
  const openApp = useOpenAppInChat();
  const openExternalApp = useOpenExternalAppInChat();

  // Sorted by when each was pinned, so they wait for the slowest list
  // rather than reshuffle as the lists arrive.
  if (
    chats.isLoading ||
    runs.isLoading ||
    projects.isLoading ||
    apps.isLoading
  ) {
    return [];
  }
  const items = buildPinnedSidebarItems({
    chats: groupSidebarTasks(chats.data ?? []),
    projects: projects.data?.data ?? [],
    apps: apps.data?.data ?? [],
    runs: runs.data ?? [],
  });
  return items.map((pinned): PinnedItem => {
    switch (pinned.type) {
      case "chat": {
        const chat = pinned.item;
        return {
          key: `chat:${chat.id}`,
          shape: "row",
          title: getConversationDisplayTitle(chat.title, chat.messages),
          icon: <MessageCircle />,
          href: conversationHref(chat),
          usedAt: chat.lastMessageAt,
          onUnpin: () => unpinChat.mutate({ id: chat.id, pinned: false }),
        };
      }
      case "project": {
        const project = pinned.item;
        return {
          key: `project:${project.id}`,
          shape: "card",
          title: project.name,
          icon: project.icon ? (
            <AgentIcon icon={project.icon} fallbackType="project" size={16} />
          ) : (
            <Folder />
          ),
          href: `/projects/${project.id}`,
          onUnpin: () => unpinProject.mutate({ id: project.id, pinned: false }),
        };
      }
      case "app": {
        const app = pinned.item;
        const owned = app.source === "owned";
        return {
          key: owned
            ? `app:${app.id}`
            : `app:${app.mcpServerId}:${app.resourceUri}`,
          shape: "card",
          title: app.name,
          icon: (
            <McpCatalogIcon
              icon={app.iconUrl ?? app.icon}
              size={16}
              fallback={owned ? AppWindow : undefined}
            />
          ),
          // An app opens in a chat made for it, so it has no address of its own.
          onOpen: async () => {
            const result = owned
              ? await openApp.mutateAsync(app.id)
              : await openExternalApp.mutateAsync({
                  mcpServerId: app.mcpServerId,
                  resourceUri: app.resourceUri,
                });
            if (result?.conversationId) {
              router.push(`/chat/${result.conversationId}`);
            }
          },
          onUnpin: () =>
            unpinApp.mutate({ pinned: false, target: pinAppTarget(app) }),
        };
      }
      default: {
        const run = pinned.item;
        return {
          key: `run:${run.taskId}`,
          shape: "row",
          title: run.title ?? run.agent?.name ?? "Run",
          icon: (
            <RunStateIcon
              state={run.state}
              attentionState={run.attentionState}
              startedAt={run.startedAt}
              endedAt={run.endedAt}
              hardDeadlineAt={run.hardDeadlineAt}
            />
          ),
          href: `/chat/runs/${run.sessionId ?? run.taskId}`,
          usedAt: run.stateChangedAt ?? run.startedAt,
          onUnpin: () =>
            updateRun.mutate({ taskId: run.taskId, pinnedAt: null }),
        };
      }
    }
  });
}
