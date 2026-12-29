import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import {
  useMutation,
  usePrefetchQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { handleApiError, throwOnApiError, toApiError } from "@/lib/utils/api";

export const connectedDevicesQueryKey = ["connected-devices"] as const;

export type ConnectedDevice =
  archestraApiTypes.GetConnectedDevicesResponses["200"][number];

/**
 * The computers the `archestra` app is signed in on for the signed-in user,
 * each with its agents, whether it is online and its MCP servers. Read again
 * every 5 seconds, so the page shows a computer that came online or signed
 * out.
 */
export function useConnectedDevices(options?: {
  enabled?: boolean;
  /** A computer is about to sign in: read every second until it is listed. */
  soon?: boolean;
}) {
  return useQuery({
    queryKey: connectedDevicesQueryKey,
    enabled: options?.enabled ?? true,
    refetchInterval: options?.soon
      ? CONNECTED_DEVICES_SOON_POLL_MS
      : CONNECTED_DEVICES_POLL_MS,
    queryFn: fetchConnectedDevices,
  });
}

/**
 * Starts reading the computers before anything lists them, so the list does
 * not wait for the rest of the page first.
 */
export function usePrefetchConnectedDevices(): void {
  usePrefetchQuery({
    queryKey: connectedDevicesQueryKey,
    queryFn: fetchConnectedDevices,
  });
}

/**
 * Revokes one computer: the app's sign-in on it ends, with its agents, its
 * MCP servers and its session uploads. What the page shows of the agents and
 * of the app's sign-in is read again.
 */
export function useRevokeConnectedDevice() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { data, error } = await archestraApiSdk.revokeConnectedDevice({
        path: { id },
      });
      if (error) {
        handleApiError(error);
        throw toApiError(error);
      }
      return data;
    },
    onSuccess: () => {
      toast.success("Device revoked");
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: connectedDevicesQueryKey }),
        queryClient.invalidateQueries({ queryKey: ["connected-clients"] }),
        queryClient.invalidateQueries({ queryKey: ["desktop-devices"] }),
      ]);
    },
  });
}

// ===

async function fetchConnectedDevices() {
  const { data, error } = await archestraApiSdk.getConnectedDevices();
  throwOnApiError(error, { toastOnError: false });
  return data ?? [];
}

const CONNECTED_DEVICES_POLL_MS = 5_000;
const CONNECTED_DEVICES_SOON_POLL_MS = 1_000;
