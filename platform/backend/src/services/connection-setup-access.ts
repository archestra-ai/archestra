import { userHasPermission } from "@/auth";
import { getPluginPermissionChecker } from "@/auth/plugin-permissions";
import { AgentModel, PluginModel } from "@/models";
import { pluginDeliveryBudgetError } from "@/plugins/delivery-budget";
import { ResourcePermissions } from "@/services/resource-permissions";
import { ApiError, GATEWAY_CAPABLE_AGENT_TYPES } from "@/types";

/**
 * Access checks a connection setup makes twice: when the Connect page creates
 * it, and again when its ticket is redeemed, against live state.
 */

/**
 * Resolve a gateway the user can access (live team membership / scope checks
 * via AgentModel.findById), constrained to the expected org and agent type.
 */
export async function findAccessibleGateway(params: {
  agentId: string;
  organizationId: string;
  userId: string;
}) {
  const { agentId, organizationId, userId } = params;

  const [canRead, isAdmin] = await Promise.all([
    userHasPermission(userId, organizationId, "mcpGateway", "read"),
    ResourcePermissions.allows({
      userId: userId,
      organizationId: organizationId,
      resource: "mcpGateway",
      scope: "*",
      action: "update",
    }),
  ]);
  if (!canRead && !isAdmin) return null;

  const agent = await AgentModel.findById(agentId, userId, isAdmin);
  if (!agent || agent.organizationId !== organizationId) return null;
  if (!GATEWAY_AGENT_TYPES.has(agent.agentType)) return null;

  return agent;
}

/**
 * The org's single LLM Proxy, if the user may route through it. Permission-only
 * (llmProxy read or admin) — there is no per-agent proxy access resolution.
 */
export async function findAccessibleLlmProxy(params: {
  organizationId: string;
  userId: string;
}) {
  const { organizationId, userId } = params;
  const canRead = await userHasPermission(
    userId,
    organizationId,
    "llmProxy",
    "read",
  );
  if (!canRead) return null;
  return AgentModel.getOrgLlmProxy(organizationId);
}

/**
 * Whether the user may install a plugin: a `use` grant on it (or at `*`).
 * Loads the user's plugin grants once for every plugin a request checks.
 */
export async function pluginUseChecker(params: {
  userId: string;
  organizationId: string;
}): Promise<(pluginId: string) => boolean> {
  const checker = await getPluginPermissionChecker(params);
  return (pluginId) => checker.allowsScoped(pluginId, "use");
}

export async function assertPluginDeliveryBudget(params: {
  ids: string[];
  organizationId: string;
}): Promise<void> {
  const error = pluginDeliveryBudgetError(
    await PluginModel.getApprovedDeliveryStats(params),
  );
  if (error) throw new ApiError(400, error);
}

// === Internal helpers

const GATEWAY_AGENT_TYPES = new Set<string>(GATEWAY_CAPABLE_AGENT_TYPES);
