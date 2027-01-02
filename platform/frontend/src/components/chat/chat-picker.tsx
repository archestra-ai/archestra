"use client";

import { Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  CHAT_ROW_CLASS,
  ChatListNote,
  ChatSearchInput,
} from "@/components/chat/chat-switcher";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@/components/kit/popover";
import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import { chatsWithAgent, useAgentChats } from "@/lib/chat/agent-chats.query";
import { type ChatLaunch, chatHrefWithDraft } from "@/lib/chat/chat-launch";
import { chatPicker, useChatPick } from "@/lib/chat/chat-picker";
import { getConversationDisplayTitle } from "@/lib/chat/chat-utils";
import { useConversations } from "@/lib/chat/chat.query";
import { conversationHref } from "@/lib/chat/conversation-href";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import { usePathname } from "@/lib/navigation";

/**
 * The chats a prompt can go to, at the button that was pressed: a new one
 * first, then the reader's own with the same agent. In an existing chat the
 * prompt waits in the composer. Opened only when there is a chat to choose.
 */
export function ChatPicker() {
  const pick = useChatPick();
  const pathname = usePathname();
  const anchorRef = useRef<HTMLElement | null>(null);
  anchorRef.current = pick?.anchor ?? null;
  // Picking a chat leaves the page.
  const openedOn = useRef(pathname);
  useEffect(() => {
    if (pathname !== openedOn.current) chatPicker.close();
  }, [pathname]);
  if (!pick) return null;
  const { launch, anchor, offersNewChat } = pick;
  return (
    <Popover open onOpenChange={(open) => !open && chatPicker.close()}>
      <PopoverAnchor virtualRef={anchorRef as React.RefObject<HTMLElement>} />
      <PopoverContent
        align="end"
        aria-label="Choose a chat"
        collisionPadding={8}
        className="flex max-h-[min(32rem,70vh)] w-80 max-w-[calc(100vw-1rem)] flex-col gap-2 p-2"
        onInteractOutside={(event) => {
          // A link closes the list itself: see `chatPicker.closeAt`.
          if (
            anchor instanceof HTMLAnchorElement &&
            anchor.contains(event.target as Node)
          )
            event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (document.activeElement === document.body) anchor.focus();
        }}
      >
        <Chats launch={launch} offersNewChat={offersNewChat} />
      </PopoverContent>
    </Popover>
  );
}

// === Internal helpers

/** As many as are found at a glance, without a search. */
const FEW_CHATS = 6;

function Chats({
  launch,
  offersNewChat,
}: {
  launch: ChatLaunch;
  offersNewChat: boolean;
}) {
  const [term, setTerm] = useState("");
  const { data: chats } = useAgentChats({
    agentId: launch.agentId,
    enabled: true,
  });
  return (
    <>
      {(chats?.length ?? 0) > FEW_CHATS && (
        <ChatSearchInput value={term} onChange={setTerm} />
      )}
      <div className="flex min-h-0 flex-col overflow-y-auto">
        {offersNewChat && !term.trim() && (
          <Link href={launch.href} className={CHAT_ROW_CLASS}>
            <Plus aria-hidden />
            <span>New chat</span>
          </Link>
        )}
        <ExistingChats launch={launch} term={term.trim()} />
      </div>
    </>
  );
}

function ExistingChats({ launch, term }: { launch: ChatLaunch; term: string }) {
  const search = useDebouncedValue(term, 250);
  const all = useAgentChats({ agentId: launch.agentId, enabled: true });
  // The server also looks inside the messages.
  const found = useConversations({ enabled: !!search, search });
  const chats = search ? found : all;
  if (search !== term || chats.isLoading)
    return <ChatListNote>{term ? "Searching…" : "Loading…"}</ChatListNote>;
  if (chats.isError) return <ChatListNote>Could not load chats</ChatListNote>;
  const rows = chatsWithAgent(chats.data ?? [], launch.agentId);
  if (rows.length === 0) return <ChatListNote>No chats found</ChatListNote>;
  return rows.map((chat) => (
    <Link
      key={chat.id}
      href={chatHrefWithDraft({
        href: conversationHref(chat),
        draft: launch.text,
        from: launch.from,
      })}
      className={CHAT_ROW_CLASS}
    >
      <Truncate className="flex-1">
        {getConversationDisplayTitle(chat.title, chat.messages)}
      </Truncate>
    </Link>
  ));
}
