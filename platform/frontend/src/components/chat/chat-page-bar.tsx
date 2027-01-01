"use client";

import type { ReactNode } from "react";
import { chatNavItems } from "@/app/_parts/main-nav";
import { isNavItemPermitted } from "@/app/_parts/studio-nav";
import { useNavPermissionMap } from "@/app/_parts/use-settings-area-access";
import { ChatSwitcher } from "@/components/chat/chat-switcher";
import { PageBar } from "@/components/kit/page-header";
import { chatOrigin } from "@/lib/chat/chat-launch";
import { NEW_CHAT_HREF } from "@/lib/chat/new-chat";
import { useSearchParams } from "@/lib/navigation";
import { nextPages } from "@/lib/next-pages";
import { useNavOnboarding } from "@/lib/onboarding/use-nav-onboarding";

/**
 * Chat's page bar while no chat is open: the new chat, with the list of chats
 * behind its name, then projects and apps as the other tabs.
 */
export function ChatPageBar({
  title = "New chat",
  current,
  actions,
  primaryAction,
}: {
  title?: string;
  /** The open list; none on the new chat. */
  current?: ChatList;
  actions?: ReactNode;
  primaryAction?: ReactNode;
}) {
  const origin = chatOrigin(useSearchParams());
  const permissionMap = useNavPermissionMap();
  const { unseenKeys, markSeen } = useNavOnboarding();
  const lists = chatNavItems.filter(
    (item) =>
      item.url in LIST_BY_URL &&
      permissionMap &&
      isNavItemPermitted(item, permissionMap),
  );
  return (
    <PageBar
      back={origin}
      tabs={{
        "aria-label": "Chat",
        lead: (
          <>
            {current && (
              <h1 className="sr-only">
                {current === "projects" ? "Projects" : "Apps"}
              </h1>
            )}
            <ChatSwitcher
              title={<span>{title}</span>}
              href={current ? NEW_CHAT_HREF : undefined}
            />
          </>
        ),
        value: current ?? "",
        items: lists.map(({ url, title: label, dotKey }) => ({
          value: LIST_BY_URL[url],
          label,
          href: nextPages.nextPageFor(url) ?? url,
          isNew: !!dotKey && unseenKeys.has(dotKey),
        })),
        onValueChange: (value) => {
          const dotKey = lists.find(
            (item) => LIST_BY_URL[item.url] === value,
          )?.dotKey;
          if (dotKey) markSeen(dotKey);
        },
      }}
      actions={actions}
      primaryAction={primaryAction}
    />
  );
}

// === Internal helpers

type ChatList = "projects" | "apps";

const LIST_BY_URL: Record<string, ChatList> = {
  "/projects": "projects",
  "/apps": "apps",
};
