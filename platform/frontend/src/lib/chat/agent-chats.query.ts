import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import {
  type QueryClient,
  queryOptions,
  useQuery,
} from "@tanstack/react-query";
import { conversationsQueryKey } from "@/lib/chat/conversations-query-key";
import { throwOnApiError } from "@/lib/utils/api";

type Chat = archestraApiTypes.GetChatConversationsResponses["200"][number];

/** The reader's chats with one agent, or with any when it is null. */
export function useAgentChats({
  agentId,
  enabled,
}: {
  agentId: string | null;
  enabled: boolean;
}) {
  return useQuery({
    ...chatsQuery,
    enabled,
    select: (chats) => chatsWithAgent(chats, agentId),
  });
}

/** As `useAgentChats`, once, for a click that has to know. */
export async function fetchAgentChats(
  queryClient: QueryClient,
  agentId: string | null,
): Promise<Chat[]> {
  return chatsWithAgent(await queryClient.fetchQuery(chatsQuery), agentId);
}

export function chatsWithAgent(chats: Chat[], agentId: string | null): Chat[] {
  return agentId ? chats.filter((chat) => chat.agentId === agentId) : chats;
}

// === Internal helpers

/**
 * As many as the server lists: the sidebar's short list would miss an agent
 * the reader hasn't talked to lately.
 */
const LIMIT = 250;

const chatsQuery = queryOptions({
  queryKey: conversationsQueryKey({ limit: LIMIT }),
  queryFn: async () => {
    const { data, error } = await archestraApiSdk.getChatConversations({
      query: { includeArtifacts: false, limit: LIMIT },
    });
    throwOnApiError(error, { toastOnError: false });
    return data ?? [];
  },
  staleTime: 30_000,
});
