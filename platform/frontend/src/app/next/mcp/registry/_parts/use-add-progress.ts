import { useMutationState } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useSession } from "@/lib/auth/auth.query";
import { isInstallInProgress } from "@/lib/mcp/install-status";
import { useMcpRegistryIssueIndex } from "@/lib/mcp/mcp-registry.query";
import { INSTALL_MCP_SERVER_MUTATION_KEY } from "@/lib/mcp/mcp-server.query";

/** How adding a server went since the page was opened. */
export type AddProgress = "installing" | "added" | "failed" | null;

/**
 * The reader's own installs as the lists show them: what an Add pressed on
 * this visit came to, from the request itself and then from the install's
 * live status.
 */
export function useAddProgress() {
  const [openedAt] = useState(() => Date.now());
  const { data: session } = useSession();
  const userId = session?.user?.id;
  const { data: index, dataUpdatedAt } = useMcpRegistryIssueIndex();
  const requests = useMutationState({
    filters: { mutationKey: INSTALL_MCP_SERVER_MUTATION_KEY },
    select: ({ state }) => ({
      catalogId: (state.variables as { catalogId?: string } | undefined)
        ?.catalogId,
      at: state.submittedAt,
      pending: state.status === "pending",
      installed: !!(state.data as { installedServer?: unknown } | undefined)
        ?.installedServer,
    }),
  });
  return useMemo(() => {
    const byCatalog = new Map<string, AddProgress>();
    for (const { catalogId, at, pending, installed } of requests) {
      if (!catalogId || at < openedAt) continue;
      const servers = (index?.servers ?? []).filter(
        (server) => server.catalogId === catalogId && server.ownerId === userId,
      );
      let progress: AddProgress;
      if (pending) progress = "installing";
      else if (!installed) progress = "failed";
      else if (servers.length === 0)
        // Not read since, or uninstalled again.
        progress = dataUpdatedAt < at ? "installing" : null;
      else if (
        servers.some((server) =>
          isInstallInProgress(server.localInstallationStatus),
        )
      )
        progress = "installing";
      else
        progress = servers.every(
          (server) => server.localInstallationStatus === "error",
        )
          ? "failed"
          : "added";
      byCatalog.set(catalogId, progress);
    }
    return {
      of: (catalogId: string) => byCatalog.get(catalogId) ?? null,
      /** Ids of the servers added on this visit, the newest first. */
      addedIds: [...byCatalog]
        .filter(([, progress]) => progress === "added")
        .map(([id]) => id)
        .reverse(),
      /** It has an install of the reader's own, so it is no longer on offer. */
      isOwned: (catalogId: string) =>
        (index?.servers ?? []).some(
          (server) =>
            server.catalogId === catalogId && server.ownerId === userId,
        ),
    };
  }, [requests, openedAt, index?.servers, dataUpdatedAt, userId]);
}
