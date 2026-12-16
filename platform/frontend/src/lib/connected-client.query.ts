import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { handleApiError, throwOnApiError, toApiError } from "@/lib/utils/api";

const {
  disconnectConnectedClient,
  getConnectedClients,
  getDisconnectReference,
} = archestraApiSdk;

export type ConnectedClient =
  archestraApiTypes.GetConnectedClientsResponses["200"][number];

const connectedClientKeys = {
  all: ["connected-clients"] as const,
  mine: () => [...connectedClientKeys.all, "mine"] as const,
  disconnectReference: () =>
    [...connectedClientKeys.all, "disconnect-reference"] as const,
};

/**
 * The signed-in user's connected agents, most recently connected first, each
 * with when its gateway or LLM proxy traffic was last seen, and what the
 * `archestra` program reported of its newest setup. `refetchInterval` reads
 * the list again while a caller waits for a report.
 */
export function useConnectedClients(
  params: {
    refetchInterval?: (data: ConnectedClient[] | undefined) => number | false;
  } = {},
) {
  const { refetchInterval } = params;
  return useQuery({
    queryKey: connectedClientKeys.mine(),
    refetchInterval: refetchInterval
      ? (query) => refetchInterval(query.state.data)
      : undefined,
    queryFn: async () => {
      const response = await getConnectedClients();
      throwOnApiError(response.error, { toastOnError: false });
      return response.data ?? [];
    },
  });
}

/** A reference lives ten minutes; one on screen is replaced well before. */
const DISCONNECT_REFERENCE_REFRESH_MS = 4 * 60 * 1000;

/**
 * The reference that goes into the cleanup prompt while its dialog is open.
 * Guardrails leave the conversation that presents it unchecked, so the
 * cleanup can remove the gateway without depending on it. Null until it
 * loads and when it cannot be issued: the prompt then works without one,
 * under Guardrails.
 */
export function useDisconnectReference() {
  return useQuery({
    queryKey: connectedClientKeys.disconnectReference(),
    // A dialog opened again gets a reference with its whole lifetime left.
    gcTime: 0,
    staleTime: 0,
    refetchInterval: DISCONNECT_REFERENCE_REFRESH_MS,
    retry: false,
    queryFn: async () => {
      const response = await getDisconnectReference();
      return response.data?.reference ?? null;
    },
  });
}

/**
 * Disconnect one of the signed-in user's agents on the server. Its local
 * config stays until the user runs the cleanup prompt. `quiet`: no word on
 * success, for an agent the list already shows as disconnected.
 */
export function useDisconnectConnectedClient(params: { quiet?: boolean } = {}) {
  const { quiet } = params;
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (clientId: ConnectedClient["clientId"]) => {
      const { data, error } = await disconnectConnectedClient({
        path: { clientId },
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      if (!quiet) toast.success("Disconnected.");
      queryClient.invalidateQueries({ queryKey: connectedClientKeys.all });
    },
  });
}
