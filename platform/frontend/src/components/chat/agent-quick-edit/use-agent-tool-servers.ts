"use client";

import { isBuiltInCatalogId } from "@archestra/shared";
import { useMemo, useState } from "react";
import {
  useAllProfileTools,
  useUpdateAgentServerTools,
} from "@/lib/agent-tools.query";
import { useArchestraMcpIdentity } from "@/lib/mcp/archestra-mcp-server";
import { useMcpCatalogDirectory } from "@/lib/mcp/mcp-registry.query";
import { useMcpRegistryRowsByIds } from "@/lib/mcp/use-mcp-registry-rows-by-ids";

/**
 * A Manual-mode agent's tools grouped by the MCP server they come from: the
 * servers in order (the one just added first), each server's assigned tool
 * ids and whether any uses one shared connection, each server's total tool
 * count, and removing a whole server (its error kept per server). The quick
 * edit's Tools section draws this; a `/next` agent page can draw the same
 * rows with kit parts.
 */
export function useAgentToolServers({
  agentId,
  highlightCatalogId,
}: {
  agentId: string;
  /** A server just added, listed first. */
  highlightCatalogId: string | null;
}) {
  const { data: catalogItems = [] } = useMcpCatalogDirectory();
  const { data: assignedToolsData, isPending } = useAllProfileTools({
    filters: { agentId },
    skipPagination: true,
    includeToolDetails: false,
    enabled: !!agentId,
  });
  const { catalogName: builtInCatalogName } = useArchestraMcpIdentity();
  const serverTools = useUpdateAgentServerTools();
  const [removeErrors, setRemoveErrors] = useState<Record<string, string>>({});

  const assignedByCatalog = useMemo(() => {
    const map = new Map<
      string,
      { toolIds: string[]; hasStaticCredential: boolean }
    >();
    for (const assignment of assignedToolsData?.data ?? []) {
      const catalogId = assignment.tool.catalogId;
      if (!catalogId) continue;
      const entry = map.get(catalogId) ?? {
        toolIds: [],
        hasStaticCredential: false,
      };
      entry.toolIds.push(assignment.tool.id);
      if (assignment.credentialResolutionMode === "static") {
        entry.hasStaticCredential = true;
      }
      map.set(catalogId, entry);
    }
    return map;
  }, [assignedToolsData]);

  // The newest addition first, so the row the user just added is in view.
  const assignedCatalogs = useMemo(
    () =>
      catalogItems
        .filter((catalog) => assignedByCatalog.has(catalog.id))
        .sort(
          (a, b) =>
            Number(b.id === highlightCatalogId) -
            Number(a.id === highlightCatalogId),
        ),
    [catalogItems, assignedByCatalog, highlightCatalogId],
  );
  // The registry row counts the tools its picker lists.
  const assignedRows = useMcpRegistryRowsByIds([...assignedByCatalog.keys()], {
    includeBuiltIn: true,
    includeApps: true,
  });
  const toolCountByCatalog = useMemo(
    () => new Map(assignedRows.data.map((row) => [row.id, row.toolCount])),
    [assignedRows.data],
  );

  const removeServer = (catalogId: string) => {
    const entry = assignedByCatalog.get(catalogId);
    if (!entry) return;
    setRemoveErrors(({ [catalogId]: _cleared, ...rest }) => rest);
    serverTools.mutate(
      {
        agentId,
        add: [],
        remove: entry.toolIds,
        builtIn: isBuiltInCatalogId(catalogId),
      },
      {
        onError: (error) =>
          setRemoveErrors((current) => ({
            ...current,
            [catalogId]: `Couldn't remove. ${error.message}`,
          })),
      },
    );
  };

  const assignedToolCount = assignedToolsData?.data?.length ?? 0;

  return {
    isPending,
    catalogItems,
    assignedByCatalog,
    assignedCatalogs,
    toolCountByCatalog,
    builtInCatalogName,
    removeErrors,
    removeServer,
    removing: serverTools.isPending,
    assignedToolCount,
  };
}
