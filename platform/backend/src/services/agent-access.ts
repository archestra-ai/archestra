// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { assertNotManaged } from "@/auth/iac-managed-lock";
import AgentModel from "@/models/agent";
import { ResourcePermissions } from "@/services/resource-permissions";
import { ApiError } from "@/types";

/**
 * The agent a caller names, once it is known to be in the caller's
 * organization and the caller holds the action on it through a grant, on the
 * agent itself or on every agent of its kind. An MCP gateway answers to
 * `mcpGateway` grants, every other agent to `agent` grants.
 *
 * An agent of another organization reads as missing: 404, the same answer as
 * an id that names nothing. An agent of this organization the caller may not
 * act on is 403.
 */
export async function requireAgentAccess(params: {
  agentId: string;
  organizationId: string;
  userId: string;
  action: "read" | "update";
}) {
  const agent = await AgentModel.findById(params.agentId);
  if (!agent || agent.organizationId !== params.organizationId) {
    throw new ApiError(404, "Agent not found");
  }
  await ResourcePermissions.require({
    organizationId: params.organizationId,
    userId: params.userId,
    resource: agent.agentType === "mcp_gateway" ? "mcpGateway" : "agent",
    scope: agent.id,
    action: params.action,
  });
  if (params.action === "update") {
    await assertNotManaged({
      organizationId: params.organizationId,
      kind: "agent",
      ids: [agent.id],
    });
  }
  return agent;
}
