import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useQuery } from "@tanstack/react-query";
import { useConfig } from "@/lib/config/config.query";
import { useOrganization } from "@/lib/organization.query";
import { throwOnApiError } from "@/lib/utils/api";

export type ConnectManifest =
  archestraApiTypes.GetArchestraCliConnectManifestResponses["200"];

/**
 * What this deployment tells the `archestra` program: the program version it
 * serves and the apps it can set up from the terminal. The Connect page reads
 * it to decide whether to offer `archestra connect`. Read once per OS; a
 * failed read keeps today's commands, so it shows no toast.
 *
 * The app experience is in beta: where the deployment's beta flag is off, or
 * the organization turned the app off, the result is `null` without a
 * request, and the page offers only the per-agent installers.
 */
export function useConnectManifest(params: {
  platform: "macos" | "linux" | "windows";
}): { data: ConnectManifest | null | undefined; isPending: boolean } {
  const appOffered = useConnectAppOffered();
  const query = useQuery({
    queryKey: ["archestra-cli-connect-manifest", params.platform] as const,
    enabled: appOffered === true,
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
  if (appOffered === undefined) return { data: undefined, isPending: true };
  if (!appOffered) return { data: null, isPending: false };
  return { data: query.data, isPending: query.isPending };
}

// ===

const MANIFEST_STALE_MS = 5 * 60_000;

/**
 * Whether the Connect page offers the `archestra` app: the deployment's beta
 * flag is on and the organization has not turned the app off. Undefined
 * while either is still loading; a failed read of either keeps the
 * installers.
 */
function useConnectAppOffered(): boolean | undefined {
  const config = useConfig();
  const organization = useOrganization();
  if (config.isPending) return undefined;
  if (config.data?.features.connectAppEnabled !== true) return false;
  if (organization.isPending) return undefined;
  return organization.data?.connectionAppEnabled === true;
}
