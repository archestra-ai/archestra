/** Where a new chat opens: the empty composer. */
export const NEW_CHAT_HREF = "/chat";

/**
 * Whether the page is already an empty new chat. Conversations are created by
 * their first message, so `/chat` is always empty, whatever project or agent
 * its query preselects.
 */
export function isEmptyNewChat(pathname: string): boolean {
  return pathname === NEW_CHAT_HREF;
}

/**
 * Opens an empty chat for New chat and Alt+N. On an empty chat already, it
 * stays there rather than opening another one, so the draft in it survives.
 * Returns whether it navigated.
 */
export function openNewChat({
  pathname,
  navigate,
}: {
  pathname: string;
  navigate: (href: string) => void;
}): boolean {
  if (isEmptyNewChat(pathname)) return false;
  navigate(NEW_CHAT_HREF);
  return true;
}
