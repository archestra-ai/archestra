"use client";

import { BUILT_IN_AGENT_IDS } from "@archestra/shared";
import {
  ChevronDown,
  MessageCircle,
  MessageCirclePlus,
  Plus,
} from "lucide-react";
import { type ReactNode, useRef } from "react";
import { Button } from "@/components/kit/button";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import Link from "@/components/link";
import { useChatAgentBootstrap } from "@/lib/agent.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useAgentChats } from "@/lib/chat/agent-chats.query";
import { draftChatHref } from "@/lib/chat/chat-launch";
import { chatPicker } from "@/lib/chat/chat-picker";
import { useCurrentHref } from "@/lib/chat/use-current-href";

/**
 * A list's "Add …" button. It opens a menu with every way to add one, its page
 * first, so none is hidden behind another. With `draft` chat is among them: a
 * new one with the draft to finish, or one the reader already has with the same
 * agent, offered only when there is one. A list with a single way gets a plain
 * link.
 *
 * A new chat opens on the built-in keeper, which has the tools to create
 * things, rather than on whichever agent they last talked to. A reader who may
 * not use the keeper gets their usual agent.
 */
export function AddButton({
  href,
  noun,
  draft,
  children,
}: {
  href: string;
  /** What it adds, such as "agent". */
  noun: string;
  draft?: string;
  /** More menu items. */
  children?: ReactNode;
}) {
  const from = useCurrentHref();
  const { data: agents, isPending } = useChatAgentBootstrap();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const picksChat = useRef(false);
  const agentId = agents?.find(
    (agent) =>
      agent.builtInAgentConfig?.name === BUILT_IN_AGENT_IDS.PLATFORM_KEEPER,
  )?.id;
  const { data: canReadChats } = useHasPermissions({ chat: ["read"] });
  const { data: chats } = useAgentChats({
    agentId: agentId ?? null,
    enabled: !!draft && !isPending && canReadChats === true,
  });
  const chatHref = draft ? draftChatHref({ draft, from, agentId }) : null;
  if (!chatHref && !children) {
    return (
      <Button variant="primary" asChild>
        <Link href={href}>
          <Plus />
          <span>{`Add ${noun}`}</span>
        </Link>
      </Button>
    );
  }
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button ref={buttonRef} type="button" variant="primary">
          <Plus />
          <span>{`Add ${noun}`}</span>
          <ChevronDown />
        </Button>
      </MenuTrigger>
      <MenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          // The list of chats takes the menu's place, and the keyboard.
          if (!picksChat.current || !chatHref || !buttonRef.current) return;
          picksChat.current = false;
          event.preventDefault();
          chatPicker.open({
            href: chatHref,
            anchor: buttonRef.current,
            offersNewChat: false,
          });
        }}
      >
        <MenuItem icon={<Plus />} asChild>
          <Link href={href}>{`Create ${noun}`}</Link>
        </MenuItem>
        {chatHref && (
          <>
            {/* Opened sooner, the chat would start on another agent. */}
            <MenuItem icon={<MessageCirclePlus />} disabled={isPending} asChild>
              <Link href={chatHref}>{`Create ${noun} in new chat`}</Link>
            </MenuItem>
            {!isPending && !!chats?.length && (
              <MenuItem
                icon={<MessageCircle />}
                onSelect={() => {
                  picksChat.current = true;
                }}
              >
                {`Create ${noun} in existing chat…`}
              </MenuItem>
            )}
          </>
        )}
        {children && <MenuSeparator />}
        {children}
      </MenuContent>
    </Menu>
  );
}
