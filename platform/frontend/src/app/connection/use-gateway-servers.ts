"use client";

import { useMemo } from "react";
import { useProfile } from "@/lib/agent.query";
import { useInternalMcpCatalog } from "@/lib/mcp/internal-mcp-catalog.query";
import { useMcpRegistryRowsByIds } from "@/lib/mcp/use-mcp-registry-rows-by-ids";

/** One MCP server a gateway exposes, most tools first. */
export interface GatewayServer {
  key: string;
  catalogId: string | null;
  /**
   * The catalog entry's name, else one made from its tools' `<server>__`
   * prefix; null when neither is known.
   */
  catalogName: string | null;
  icon: string | null;
  description: string | null;
  toolCount: number;
}

/**
 * The MCP servers a gateway exposes. An "access all tools" gateway has no
 * tool list of its own, so every server in the org's catalog counts.
 */
export function useGatewayServers(gatewayId: string | undefined) {
  const profileQuery = useProfile(gatewayId);
  const gateway = profileQuery.data;
  const accessAll = gateway?.accessAllTools ?? false;
  // An "access all tools" gateway lists every server in the registry, with
  // its description and tool count, so it reads the whole catalog. Any other
  // gateway only needs the catalogs its own tools come from, by id. Apps are
  // catalog entries too; without them an app's tools have no name (the
  // backend leaves them out for callers who can't read apps).
  const { data: fullCatalog } = useInternalMcpCatalog({
    includeApps: true,
    enabled: !!gateway && accessAll,
  });
  const toolCatalogIds = useMemo(
    () =>
      accessAll
        ? []
        : [
            ...new Set(
              (gateway?.tools ?? []).flatMap((tool) =>
                tool.catalogId ? [tool.catalogId] : [],
              ),
            ),
          ],
    [accessAll, gateway?.tools],
  );
  const toolCatalogRows = useMcpRegistryRowsByIds(toolCatalogIds, {
    includeBuiltIn: true,
    includeApps: true,
  });
  const catalog: Array<{
    id: string;
    name: string;
    serverType: string;
    icon: string | null;
    iconUrl?: string | null;
    description: string | null;
    toolCount?: number;
  }> = accessAll ? (fullCatalog ?? NO_CATALOG) : toolCatalogRows.data;

  const servers = useMemo<GatewayServer[]>(() => {
    const byId = new Map(catalog.map((c) => [c.id, c]));
    if (accessAll) {
      // An "access all tools" gateway covers the MCP registry, not apps.
      return catalog
        .filter((c) => c.serverType !== "app")
        .map((c) => ({
          key: c.id,
          catalogId: c.id,
          catalogName: c.name,
          icon: c.icon,
          description: c.description,
          toolCount: c.toolCount ?? 0,
        }))
        .sort((a, b) => b.toolCount - a.toolCount);
    }
    const counts = new Map<string | null, number>();
    for (const t of gateway?.tools ?? []) {
      counts.set(t.catalogId, (counts.get(t.catalogId) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([catalogId, toolCount]) => {
        const item = catalogId ? byId.get(catalogId) : undefined;
        return {
          key: catalogId ?? "other",
          catalogId,
          catalogName: item?.name ?? nameFromPrefix(gateway?.tools, catalogId),
          icon: item?.iconUrl ?? item?.icon ?? null,
          description: item?.description ?? null,
          toolCount,
        };
      })
      .sort((a, b) => b.toolCount - a.toolCount);
  }, [accessAll, gateway?.tools, catalog]);

  return { gateway, profileQuery, accessAll, servers };
}

// Stable while the catalog loads, so the servers list keeps its identity.
const NO_CATALOG: never[] = [];

/** "linear__create_ticket" names its server "Linear". */
function nameFromPrefix(
  tools: { name: string; catalogId: string | null }[] | undefined,
  catalogId: string | null,
): string | null {
  const tool = tools?.find((t) => t.catalogId === catalogId);
  const i = tool?.name.indexOf("__") ?? -1;
  if (!tool || i <= 0) return null;
  return tool.name.charAt(0).toUpperCase() + tool.name.slice(1, i);
}
