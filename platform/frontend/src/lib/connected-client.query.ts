import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { isDocumentSeedFresh } from "@/lib/shell-deferral";
import { throwOnApiError } from "@/lib/utils/api";

type ConnectedClients = archestraApiTypes.GetConnectedClientsResponses["200"];

/**
 * A connected client without when it was last active, which
 * {@link useConnectedClientsLastSeen} reads.
 */
export type ConnectedClient = Omit<
  ConnectedClients["clients"][number],
  "lastSeenAt"
>;

/**
 * When each agent was last active, by its client id: null when it was not in
 * the last 30 days. An agent that is missing was not read yet.
 */
export type LastSeenByClient = Readonly<Record<string, string | null>>;

export const connectedClientKeys = {
  all: ["connected-clients"] as const,
  mine: () => [...connectedClientKeys.all, "mine"] as const,
  lastSeen: (clientIds: string[]) =>
    [...connectedClientKeys.all, "last-seen", clientIds] as const,
};

/**
 * What the signed-in user connected: whether the `archestra` app is signed
 * in for them, and their agents, most recently connected first, each with
 * what the app reported of its newest setup. `refetchInterval` reads it again
 * while a caller waits for the app to sign in.
 */
export function useConnectedClients(
  params: {
    refetchInterval?: (data: ConnectedClients | undefined) => number | false;
  } = {},
) {
  const { refetchInterval } = params;
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: connectedClientKeys.mine(),
    // The app signs in outside this page: coming back to the tab reads again.
    staleTime: 0,
    // What came with the document is this page's read.
    refetchOnMount: (query) => !isDocumentSeedFresh(queryClient, query),
    refetchInterval: refetchInterval
      ? (query) => refetchInterval(query.state.data)
      : undefined,
    queryFn: async () => {
      const response = await archestraApiSdk.getConnectedClients({
        query: { lastSeen: "omit" },
      });
      throwOnApiError(response.error, { toastOnError: false });
      return response.data ?? { appSignedIn: false, clients: [] };
    },
  });
}

/**
 * When the user's agents were last active. A read of its own: it goes through
 * a month of their traffic, and no page waits for it. An agent that connects
 * while the page is open is read once it is listed; the others keep their
 * times meanwhile.
 */
export function useConnectedClientsLastSeen(clientIds: string[]) {
  const ids = [...clientIds].sort();
  return useQuery({
    queryKey: connectedClientKeys.lastSeen(ids),
    enabled: ids.length > 0,
    placeholderData: keepPreviousData,
    queryFn: async (): Promise<LastSeenByClient> => {
      const { data, error } = await archestraApiSdk.getConnectedClients();
      throwOnApiError(error, { toastOnError: false });
      return Object.fromEntries(
        (data?.clients ?? []).map((c) => [c.clientId, c.lastSeenAt]),
      );
    },
  });
}

/** Reads the connected clients again: another tab approved a sign-in. */
export function useRefreshConnectedClients(): () => void {
  const queryClient = useQueryClient();
  return () =>
    void queryClient.invalidateQueries({ queryKey: connectedClientKeys.all });
}
