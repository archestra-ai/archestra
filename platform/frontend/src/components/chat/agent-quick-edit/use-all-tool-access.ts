"use client";

import {
  ARCHESTRA_MCP_CATALOG_ID,
  type archestraApiTypes,
  isPlaywrightCatalogItem,
} from "@archestra/shared";
import { useMemo } from "react";
import { useAgentKnowledgeSourceExclusions } from "@/lib/agent-knowledge-source-exclusions.query";
import { useAgentToolExclusions } from "@/lib/agent-tool-exclusions.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useArchestraMcpIdentity } from "@/lib/mcp/archestra-mcp-server";
import { useAllCatalogTools } from "@/lib/mcp/internal-mcp-catalog.query";
import { useMcpCatalogDirectory } from "@/lib/mcp/mcp-registry.query";
import { summarizeAllToolAccess } from "./all-access.utils";

type Agent = archestraApiTypes.GetAgentResponses["200"];
type Connector =
  archestraApiTypes.GetConnectorsResponses["200"]["data"][number];

/** Switching to All pre-fills exclusions for this server's tools only. */
const BUILT_IN_PREFILL_CATALOG_IDS: ReadonlySet<string> = new Set([
  ARCHESTRA_MCP_CATALOG_ID,
]);

/**
 * What an All-mode agent reaches: the servers and their tool counts
 * (`summary`), the knowledge sources it isn't excluded from, and the
 * exclusions in words (`excludedParts`, empty when nothing is excluded).
 * The quick edit's "Tools and knowledge" section draws this; a `/next`
 * agent page can draw the same summary with kit parts.
 */
export function useAllToolAccess({
  agent,
  allConnectors,
}: {
  agent: Agent;
  allConnectors: Connector[];
}) {
  const { data: catalogItems = [] } = useMcpCatalogDirectory();
  const { data: catalogTools, isPending: toolsPending } = useAllCatalogTools();
  const { data: toolExclusions } = useAgentToolExclusions(agent.id);
  const { data: canReadKnowledgeBase } = useHasPermissions({
    knowledgeSource: ["read"],
  });
  const { data: sourceExclusions } = useAgentKnowledgeSourceExclusions(
    canReadKnowledgeBase ? agent.id : undefined,
  );
  const { catalogName: builtInCatalogName } = useArchestraMcpIdentity();

  const summary = useMemo(
    () =>
      summarizeAllToolAccess({
        catalogs: catalogItems.map((catalog) =>
          catalog.id === ARCHESTRA_MCP_CATALOG_ID
            ? { ...catalog, name: builtInCatalogName }
            : isPlaywrightCatalogItem(catalog.id)
              ? { ...catalog, name: "Playwright" }
              : catalog,
        ),
        tools: catalogTools ?? [],
        excludedToolIds: toolExclusions?.excludedToolIds ?? [],
        builtInCatalogIds: BUILT_IN_PREFILL_CATALOG_IDS,
      }),
    [catalogItems, catalogTools, toolExclusions, builtInCatalogName],
  );

  const excludedSources = new Set(sourceExclusions?.excludedConnectorIds ?? []);
  const sources = allConnectors.filter(
    (connector) => !excludedSources.has(connector.id),
  );
  const excludedParts = [
    summary.excluded,
    excludedSources.size > 0
      ? `${excludedSources.size} knowledge ${excludedSources.size === 1 ? "source" : "sources"} excluded`
      : null,
  ].filter((part): part is string => !!part);

  return {
    summary,
    toolsPending,
    canReadKnowledgeBase,
    sources,
    excludedParts,
  };
}
