/**
 * Recent conversations the sidebar loads: it shows up to 15, so this leaves a
 * margin without paying for 250 rows. The chat list in a chat's title pages
 * back from here (see `useOlderConversations`).
 */
import { SIDEBAR_CONVERSATION_LIMIT } from "@archestra/shared/document-seed";

export { SIDEBAR_CONVERSATION_LIMIT };

/**
 * The cache key of one conversation list read. Mutations update every list
 * through the `["conversations"]` prefix. Kept free of React so the server
 * seed can key the sidebar's first page the same way.
 */
export function conversationsQueryKey({
  search,
  limit = SIDEBAR_CONVERSATION_LIMIT,
  until,
}: {
  search?: string;
  limit?: number;
  /** An older page: conversations last active at or before this time. */
  until?: string;
} = {}) {
  return until
    ? (["conversations", search, limit, until] as const)
    : (["conversations", search, limit] as const);
}

/** The cache key of one conversation with its messages. */
export function conversationQueryKey(conversationId: string | undefined) {
  return ["conversation", conversationId] as const;
}
