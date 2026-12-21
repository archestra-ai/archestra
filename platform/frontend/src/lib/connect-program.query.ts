import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import type { ConnectPlatform } from "@archestra/shared/connection-setup";
import { useQuery } from "@tanstack/react-query";
import { throwOnApiError } from "@/lib/utils/api";

export type ConnectManifest =
  archestraApiTypes.GetArchestraCliConnectManifestResponses["200"];

export const connectManifestQueryKey = (platform: ConnectPlatform) =>
  ["archestra-cli-connect-manifest", platform] as const;

/**
 * What this deployment tells the `archestra` program: the program version it
 * serves and the apps it can set up. The Connect page reads it to decide
 * whether to offer the app's download. Read once per OS; a failed read
 * offers none, so it shows no toast.
 */
export function useConnectManifest(params: { platform: ConnectPlatform }): {
  data: ConnectManifest | null | undefined;
  isPending: boolean;
} {
  const query = useQuery({
    queryKey: connectManifestQueryKey(params.platform),
    staleTime: MANIFEST_STALE_MS,
    refetchOnWindowFocus: false,
    retry: false,
    queryFn: async () => {
      const { data, error } =
        await archestraApiSdk.getArchestraCliConnectManifest({
          query: { platform: params.platform },
        });
      throwOnApiError(error, { toastOnError: false });
      return data ?? null;
    },
  });
  return { data: query.data, isPending: query.isPending };
}

// ===

const MANIFEST_STALE_MS = 5 * 60_000;
