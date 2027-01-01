/**
 * The chat a button started, so pressing it again continues that chat instead
 * of starting a second one. Kept in this browser, one chat per button.
 */

/** Names the button in a new chat's address, until the chat exists. */
export const CHAT_LAUNCH_PARAM = "launch";

export function launchedChatId(launch: string): string | undefined {
  try {
    return localStorage.getItem(storageKey(launch)) ?? undefined;
  } catch {
    return undefined;
  }
}

export function rememberLaunchedChat(launch: string, chatId: string): void {
  try {
    localStorage.setItem(storageKey(launch), chatId);
  } catch {
    // Without storage, the button starts a new chat each time.
  }
}

// === Internal helpers

function storageKey(launch: string): string {
  return `archestra-launched-chat:${launch}`;
}
