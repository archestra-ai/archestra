"use client";

import { ChevronDown, MessageCircle, Plus, Search } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { ChatSidebarSection } from "@/app/_parts/chat-sidebar-section";
import { SidebarPrefetchLink } from "@/app/_parts/sidebar-rows";
import { RunStateIcon } from "@/components/chat/run-state-icon";
import { Input } from "@/components/kit/field";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/kit/popover";
import { TAB_CLASS } from "@/components/kit/tabs";
import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useMyAgentRuns } from "@/lib/agent-runtime.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { getConversationDisplayTitle } from "@/lib/chat/chat-utils";
import { useConversations } from "@/lib/chat/chat.query";
import { conversationHref } from "@/lib/chat/conversation-href";
import { isEmptyNewChat, NEW_CHAT_HREF } from "@/lib/chat/new-chat";
import { useFeature } from "@/lib/config/config.query";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import { useOnce } from "@/lib/hooks/use-once";
import { usePathname } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";

/**
 * The open chat's name, which opens the list of chats: a new one, a search,
 * the pinned and the past ones. It looks like the page bar's current tab.
 *
 * With `href` the reader is on another tab: the name leads back there, and
 * only the arrow opens the list. Both forms are equally wide, so the tabs
 * after it stay where they are.
 */
export function ChatSwitcher({
  title,
  href,
}: {
  title: ReactNode;
  href?: string;
}) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  // Picking a chat closes the list.
  useEffect(() => setOpen(false), [pathname]);
  const arrow = <ChevronDown aria-hidden className="size-4 shrink-0" />;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      {href ? (
        <div className="flex shrink-0 items-center">
          <Link href={href} className={cn(TAB_CLASS, "pr-1.5")}>
            {title}
          </Link>
          <PopoverTrigger asChild>
            <UnstyledButton
              aria-label="Chats"
              className={cn(TAB_CLASS, "pr-2.5 pl-0")}
            >
              {arrow}
            </UnstyledButton>
          </PopoverTrigger>
        </div>
      ) : (
        <h1 className="flex min-w-0">
          <PopoverTrigger asChild>
            <UnstyledButton
              className={cn(
                TAB_CLASS,
                "max-w-full min-w-0 shrink bg-sidebar-accent text-strong md:max-w-90",
              )}
            >
              <span className="min-w-0 truncate">{title}</span>
              {arrow}
            </UnstyledButton>
          </PopoverTrigger>
        </h1>
      )}
      <PopoverContent
        align="start"
        aria-label="Chats"
        className="flex max-h-[min(32rem,70vh)] w-80 max-w-[calc(100vw-1rem)] flex-col gap-2 p-2"
      >
        <ChatList offersNewChat={!isEmptyNewChat(pathname)} />
      </PopoverContent>
    </Popover>
  );
}

/** A row in a list of chats. */
export const CHAT_ROW_CLASS =
  "flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-sm outline-none hover:bg-muted focus-visible:bg-muted [&_svg]:size-4 [&_svg]:shrink-0";

export function ChatSearchInput({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Input
      type="search"
      aria-label="Search chats"
      placeholder="Search chats"
      prefix={<Search aria-hidden className="size-4" />}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

/** What a list of chats says when it has no rows. */
export function ChatListNote({ children }: { children: ReactNode }) {
  return (
    <output className="px-2 py-1.5 text-sm text-muted-foreground">
      {children}
    </output>
  );
}

// === Internal helpers

function ChatList({ offersNewChat }: { offersNewChat: boolean }) {
  const fadeIn = useOnce();
  const [term, setTerm] = useState("");
  const search = useDebouncedValue(term, 250).trim();
  return (
    <>
      <ChatSearchInput value={term} onChange={setTerm} />
      <div className="flex min-h-0 flex-col overflow-y-auto">
        {term.trim() ? (
          <FoundChats search={search} typing={search !== term.trim()} />
        ) : (
          <>
            {offersNewChat && (
              <SidebarPrefetchLink
                href={NEW_CHAT_HREF}
                className={cn(CHAT_ROW_CLASS, "mb-2")}
              >
                <Plus aria-hidden />
                <span>New chat</span>
              </SidebarPrefetchLink>
            )}
            <ChatSidebarSection
              wholeHistory
              flat
              fadeIn={fadeIn}
              empty={<ChatListNote>No past chats</ChatListNote>}
            />
          </>
        )}
      </div>
    </>
  );
}

/** Chats and agent runs that match, found on the server. */
function FoundChats({ search, typing }: { search: string; typing: boolean }) {
  const pathname = usePathname();
  const { data: canReadChats } = useHasPermissions({ chat: ["read"] });
  const runtimeEnabled = useFeature("agentRuntime") === true;
  const enabled = canReadChats === true && search !== "";
  const chats = useConversations({ enabled, search, limit: FOUND_LIMIT });
  const runs = useMyAgentRuns(enabled && runtimeEnabled, { search });
  if (typing || chats.isLoading || runs.isLoading) {
    return <ChatListNote>Searching…</ChatListNote>;
  }
  if (chats.isError || runs.isError) {
    return <ChatListNote>Could not search chats</ChatListNote>;
  }
  const rows = [
    ...(chats.data ?? []).map((chat) => ({
      key: chat.id,
      href: conversationHref(chat),
      title: getConversationDisplayTitle(chat.title, chat.messages),
      icon: <MessageCircle aria-hidden className="text-muted-foreground" />,
    })),
    ...(runs.data ?? []).map((run) => ({
      key: run.taskId,
      href: `/chat/runs/${run.sessionId ?? run.taskId}`,
      title: run.title,
      icon: (
        <RunStateIcon
          state={run.state}
          attentionState={run.attentionState}
          startedAt={run.startedAt}
          endedAt={run.endedAt}
          hardDeadlineAt={run.hardDeadlineAt}
        />
      ),
    })),
  ];
  if (rows.length === 0) return <ChatListNote>No chats found</ChatListNote>;
  return rows.map(({ key, href, title, icon }) => (
    <SidebarPrefetchLink
      key={key}
      href={href}
      className={cn(
        CHAT_ROW_CLASS,
        href.split("?")[0] === pathname && "bg-muted font-medium",
      )}
    >
      {icon}
      <Truncate className="flex-1">{title}</Truncate>
    </SidebarPrefetchLink>
  ));
}

const FOUND_LIMIT = 30;
