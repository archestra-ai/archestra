/**
 * Deleting an agent or MCP gateway, for the single and bulk delete routes and
 * the built-in tool alike. A delete is a soft delete: the trash can restore
 * it.
 */
import {
  getAgentTypePermissionChecker,
  requireAgentModifyPermission,
} from "@/auth/agent-type-permissions";
import { assertNotManaged } from "@/auth/iac-managed-lock";
import { AgentModel, MemberModel, ProjectModel } from "@/models";
import { syncAgentNetworkRuntimes } from "@/services/agent-network-policy";
import { assertAgentHoldsNothingManaged } from "@/services/iac-managed-children";
import { ApiError, type AgentType } from "@/types";

/**
 * 400 copy for generic agent CRUD aimed at an `llm_proxy` row. The LLM Proxy
 * has its own management surface, so these routes never touch it.
 */
export const LLM_PROXY_MANAGED_MESSAGE =
  "The LLM Proxy is managed on the LLM Proxy page.";

type AgentTypeChecker = Awaited<
  ReturnType<typeof getAgentTypePermissionChecker>
>;

/**
 * Throws unless the caller may delete this agent: never the LLM Proxy, a
 * built-in agent or a personal MCP gateway; otherwise a delete grant on the
 * agent. An agent the caller may not delete reads as missing.
 */
export function authorizeAgentDelete(params: {
  agent: { id: string; agentType: AgentType; isPersonalGateway: boolean };
  isBuiltIn: boolean;
  checker: AgentTypeChecker;
}): void {
  const { agent, checker } = params;
  if (agent.agentType === "llm_proxy") {
    throw new ApiError(400, LLM_PROXY_MANAGED_MESSAGE);
  }
  // A caller who may not delete agents of this type learns nothing of it.
  try {
    checker.require(agent.agentType, { action: "delete", scope: agent.id });
  } catch {
    throw new ApiError(404, "Agent not found");
  }
  requireAgentModifyPermission({
    agentId: agent.id,
    action: "delete",
    checker,
    agentType: agent.agentType,
  });
  if (params.isBuiltIn) {
    throw new ApiError(403, "Built-in agents cannot be deleted");
  }
  if (agent.isPersonalGateway) {
    throw new ApiError(403, "Personal MCP gateways cannot be deleted.");
  }
}

/**
 * Soft-delete an authorized agent and clear the defaults that pin it. An agent
 * managed as code is refused for interactive callers (`auth/iac-managed-lock.ts`).
 */
export async function applyAgentDelete(params: {
  agent: { id: string; networkPolicy?: unknown };
  organizationId: string;
}): Promise<void> {
  const { agent, organizationId } = params;
  await assertNotManaged({ organizationId, kind: "agent", ids: [agent.id] });
  await assertAgentHoldsNothingManaged({ organizationId, agentId: agent.id });
  const deleted = await AgentModel.delete(agent.id);
  if (!deleted) {
    throw new ApiError(404, "Agent not found");
  }
  if (agent.networkPolicy) {
    syncAgentNetworkRuntimes({ agentId: agent.id, organizationId });
  }

  // Members who chose this agent as their personal default, and projects
  // pinning it, are shown "no default" from here on, so clear both sets of
  // rows to match. Left set, restoring the agent would silently re-pin
  // owners who were last told the pin was gone. Neither blocks the delete:
  // every chat still resolves (organization default, then the member's own
  // personal chat agent), which is what made the old "Cannot delete a
  // default agent" refusal a dead end.
  await MemberModel.clearDefaultAgent(agent.id);
  await ProjectModel.clearDefaultAgent(agent.id);
}

/** Delete one agent or MCP gateway the caller may delete. */
export async function deleteAgent(params: {
  id: string;
  organizationId: string;
  userId: string;
}): Promise<void> {
  const { id, organizationId, userId } = params;
  // The organization fence comes first so a foreign row, the LLM Proxy
  // included, reads as plain 404 rather than classifying itself.
  const agent = await AgentModel.findById(id, userId, true);
  if (!agent || agent.organizationId !== organizationId) {
    throw new ApiError(404, "Agent not found");
  }
  authorizeAgentDelete({
    agent,
    isBuiltIn: Boolean(agent.builtInAgentConfig),
    checker: await getAgentTypePermissionChecker({ userId, organizationId }),
  });
  await applyAgentDelete({ agent, organizationId });
}
