import { useMemo } from "react";
import {
  useAgentOptionsByIds,
  useAgentOptionsPage,
} from "@/lib/agent-options.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  CONNECTION_GATEWAY_FILTERS,
  CONNECTION_GATEWAY_PAGE_SIZE,
  CONNECTION_GATEWAY_REFERENCE_FILTERS,
} from "@/lib/connection-approval-seed";

/**
 * The gateways a connection page offers: the first page of the list, plus the
 * gateways the page names by id (a pick, a default, an earlier setup's), which
 * may be outside that page. The same reads the server seeds for an approval
 * document.
 */
export function useConnectionGateways(params: {
  /** Gateways the page names by id; empty values are skipped. */
  referenceIds: readonly (string | null | undefined)[];
  /** Keep the named gateways while a changed list of ids loads. */
  keepPreviousReferences?: boolean;
}) {
  const { referenceIds, keepPreviousReferences = false } = params;
  const { data: canRead } = useHasPermissions({ mcpGateway: ["read"] });
  const page = useAgentOptionsPage({
    filters: CONNECTION_GATEWAY_FILTERS,
    limit: CONNECTION_GATEWAY_PAGE_SIZE,
    enabled: canRead === true,
  });
  const references = useAgentOptionsByIds({
    ids: referenceIds.filter((id): id is string => !!id),
    // Built-ins stay hidden, matching the gateway list above.
    filters: CONNECTION_GATEWAY_REFERENCE_FILTERS,
    enabled: canRead === true,
    keepPreviousData: keepPreviousReferences,
  });
  const firstPage = page.data?.pages[0]?.data;
  const named = references.data;
  const gateways = useMemo(
    () => [
      ...new Map(
        [...(firstPage ?? []), ...(named ?? [])].map((gateway) => [
          gateway.id,
          gateway,
        ]),
      ).values(),
    ],
    [firstPage, named],
  );
  return {
    /** Undefined while the permission is still being read. */
    canRead,
    gateways,
    /** The list is not final yet: an empty list may still fill. */
    loading: canRead === undefined || (canRead === true && page.isPending),
    /**
     * The gateways named by id are still on their way, or only the ones named
     * before a change are known.
     */
    referencesLoading:
      canRead === true &&
      (references.isLoading || references.isPlaceholderData),
  };
}
