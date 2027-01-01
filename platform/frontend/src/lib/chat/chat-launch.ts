/**
 * A new chat with `draft` in the composer, for the reader to finish and send.
 * The chat opens over the page they are on; "Chat" in the sidebar leads back.
 */
export function draftChatHref(draft: string): string {
  return `/chat?${new URLSearchParams({ [CHAT_DRAFT_PARAM]: draft })}`;
}

export const CHAT_DRAFT_PARAM = "draft";
