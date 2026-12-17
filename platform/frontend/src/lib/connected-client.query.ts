import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { throwOnApiError } from "@/lib/utils/api";

type ConnectedClients = archestraApiTypes.GetConnectedClientsResponses["200"];

export type ConnectedClient = ConnectedClients["clients"][number];

const connectedClientKeys = {
  all: ["connected-clients"] as const,
  mine: () => [...connectedClientKeys.all, "mine"] as const,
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
  return useQuery({
    queryKey: connectedClientKeys.mine(),
    // The app signs in outside this page: coming back to the tab reads again.
    staleTime: 0,
    refetchInterval: refetchInterval
      ? (query) => refetchInterval(query.state.data)
      : undefined,
    queryFn: async () => {
      const response = await archestraApiSdk.getConnectedClients();
      throwOnApiError(response.error, { toastOnError: false });
      return response.data ?? { appSignedIn: false, clients: [] };
    },
  });
}

/** Reads the connected clients again: another tab approved a sign-in. */
export function useRefreshConnectedClients(): () => void {
  const queryClient = useQueryClient();
  return () =>
    void queryClient.invalidateQueries({ queryKey: connectedClientKeys.all });
}
