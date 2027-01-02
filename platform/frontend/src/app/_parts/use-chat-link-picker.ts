"use client";

import { useQueryClient } from "@tanstack/react-query";
import type { MouseEvent } from "react";
import { fetchAgentChats } from "@/lib/chat/agent-chats.query";
import { parseChatLaunch } from "@/lib/chat/chat-launch";
import { chatPicker } from "@/lib/chat/chat-picker";
import { useRouter } from "@/lib/navigation";
import { isPlainClick } from "./sidebar-rows";

/**
 * A link on the page that starts a chat with a prompt opens a new chat. When
 * the reader already has chats with the same agent, it asks which one first.
 * A click for a new tab, and a menu's or the picker's own link, which already
 * says which, go where they lead.
 */
export function useChatLinkPicker() {
  const queryClient = useQueryClient();
  const router = useRouter();
  return async (event: MouseEvent) => {
    const anchor = (event.target as Element).closest("a");
    const href = anchor?.getAttribute("href");
    if (!anchor || !href || anchor.target || !isPlainClick(event)) return;
    if (!event.currentTarget.contains(anchor)) return;
    const launch = parseChatLaunch(href);
    if (!launch) return;
    event.preventDefault();
    if (chatPicker.closeAt(anchor)) return;

    const page = window.location.href;
    // Without the list, a new chat still works.
    const chats = await fetchAgentChats(queryClient, launch.agentId).catch(
      () => [],
    );
    // The reader went elsewhere meanwhile.
    if (window.location.href !== page || !anchor.isConnected) return;
    if (chats.length > 0) chatPicker.open({ href, anchor });
    else router.push(href);
  };
}
