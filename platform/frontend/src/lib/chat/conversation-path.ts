/**
 * The conversation an existing-chat path (`/chat/<id>`) opens, or null. Other
 * `/chat/...` pages (`/chat/new`, `/chat/runs/<id>`) are not conversations.
 */
export function conversationIdOfPath(
  pathname: string | null | undefined,
): string | null {
  return CONVERSATION_PATH.exec(pathname ?? "")?.[1] ?? null;
}

// === Internal helpers

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CONVERSATION_PATH = new RegExp(`^/chat/(${UUID})$`, "i");
