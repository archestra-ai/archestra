import { getUnassignedDiscoverableTools } from "@/archestra-mcp-server/dynamic-tools";
import { AgentModel } from "@/models";
import { agentToolExclusionsService } from "@/services/agent-tool-exclusions";
import { filterToolsByCallerCatalogAccess } from "@/services/caller-catalog-access";
import { hasRequiredTools } from "@/services/external-mcp-skills";
import type { ExternalMcpSkillCatalogItem } from "@/types";

/**
 * Keep the MCP-served skills an agent can follow: those whose required tools
 * the agent can call for this caller. A skill that requires none is kept
 * without a lookup, so a catalog where no skill declares tools costs nothing.
 *
 * The tools are the ones a tool search of the agent would return: assigned
 * ones the caller may reach, and with automatic tool access, the rest of what
 * the caller may reach, both less the agent's exclusions.
 */
export async function keepSkillsWithRequiredTools<
  Item extends {
    skill: Pick<ExternalMcpSkillCatalogItem, "catalogId" | "requiredTools">;
  },
>(params: {
  skills: Item[];
  agentId: string;
  userId?: string;
  organizationId: string;
}): Promise<Item[]> {
  if (params.skills.every(({ skill }) => skill.requiredTools.length === 0)) {
    return params.skills;
  }
  const available = await agentToolsByCatalog(params);
  return params.skills.filter(({ skill }) =>
    hasRequiredTools(skill, available),
  );
}

// === Internal helpers ===

/** The agent's callable MCP tools, as each server names them, per catalog. */
async function agentToolsByCatalog(params: {
  agentId: string;
  userId?: string;
  organizationId: string;
}): Promise<Map<string, Set<string>>> {
  const { agentId, userId, organizationId } = params;
  const agent = await AgentModel.findGatewayAgentById(agentId);
  const { tools: agentTools, exclusionSets } =
    await agentToolExclusionsService.getFilteredMcpToolsByAgent(
      agentId,
      undefined,
      agent ?? undefined,
    );
  const assigned = await filterToolsByCallerCatalogAccess(agentTools, {
    userId,
    organizationId,
  });
  const discoverable = await getUnassignedDiscoverableTools({
    assignedToolNames: new Set(assigned.map((tool) => tool.name)),
    agentId,
    userId,
    organizationId,
    exclusionSets,
  });
  const byCatalog = new Map<string, Set<string>>();
  for (const tool of [...assigned, ...discoverable]) {
    if (!tool.catalogId || !tool.rawName) continue;
    const names = byCatalog.get(tool.catalogId) ?? new Set<string>();
    names.add(tool.rawName);
    byCatalog.set(tool.catalogId, names);
  }
  return byCatalog;
}
