import { useSyncExternalStore } from "react";
import { type ChatLaunch, parseChatLaunch } from "./chat-launch";

/** A prompt on its way to a chat, and the button that asked. */
type ChatPick = {
  launch: ChatLaunch;
  /** The list of chats opens at it. */
  anchor: HTMLElement;
  /** False when the reader already chose an existing chat. */
  offersNewChat: boolean;
};

/**
 * Asks which chat a prompt goes to: a new one, or one the reader already has.
 * One list for the whole page (`ChatPicker`), opened by the button pressed.
 */
class ChatPickerState {
  private pick: ChatPick | null = null;
  private listeners = new Set<() => void>();

  /** False when `href` is not a new chat with a prompt. */
  open({
    href,
    anchor,
    offersNewChat = true,
  }: {
    href: string;
    anchor: HTMLElement;
    offersNewChat?: boolean;
  }): boolean {
    const launch = parseChatLaunch(href);
    if (!launch) return false;
    this.set({ launch, anchor, offersNewChat });
    return true;
  }

  /** As `open`, or closes the list when it is already open at `anchor`. */
  toggle(pick: { href: string; anchor: HTMLElement }): boolean {
    if (this.pick?.anchor !== pick.anchor) return this.open(pick);
    this.close();
    return true;
  }

  close() {
    this.set(null);
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = () => this.pick;

  private set(pick: ChatPick | null) {
    this.pick = pick;
    for (const listener of this.listeners) listener();
  }
}

export const chatPicker = new ChatPickerState();

export function useChatPick(): ChatPick | null {
  return useSyncExternalStore(chatPicker.subscribe, chatPicker.snapshot);
}
