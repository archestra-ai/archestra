import type { z } from "zod";
import {
  getAgentTypePermissionChecker,
  requireAgentModifyPermission,
} from "@/auth";
import { assertNotManaged } from "@/auth/iac-managed-lock";
import type { Transaction } from "@/database";
import {
  AgentModel,
  AgentToolModel,
  AgentVersionModel,
  InternalMcpCatalogModel,
  McpServerModel,
  ToolModel,
} from "@/models";
import { validateAssignment } from "@/services/agent-tool-assignment";
import type { PrefetchedMcpServer } from "@/services/mcp-server-assignability";
import {
  ApiError,
  type BulkAgentToolAssignmentSchema,
  type InternalMcpCatalog,
  type Tool,
  type ToolOwnerContext,
} from "@/types";

/**
 * Bulk tool assignment, shared by the bulk-assign and bulk-update agent tool
 * routes and the bulk-assign Archestra tools.
 */

type BulkAgentToolAssignment = z.infer<typeof BulkAgentToolAssignmentSchema>;

/**
 * Assign tools to agents the caller may update. Refuses the whole batch when
 * one named agent is not modifiable and reports each assignment that fails
 * validation. Forks one config version for each agent whose tools changed. The
 * caller clears the chat tool cache of the agents in `succeeded` and
 * `duplicates`, which this layer cannot reach.
 */
export async function bulkAssignTools(params: {
  assignments: BulkAgentToolAssignment[];
  userId: string;
  organizationId: string;
}): Promise<{
  succeeded: { agentId: string; toolId: string }[];
  failed: { agentId: string; toolId: string; error: string }[];
  duplicates: { agentId: string; toolId: string }[];
}> {
  const { assignments, userId, organizationId } = params;
  const { existingAgentIds, ownerContextsByAgentId } =
    await assertCanModifyAgents({
      userId,
      organizationId,
      agentIds: [...new Set(assignments.map((a) => a.agentId))],
    });
  const { validated, failed } = await prepareToolAssignments({
    assignments,
    existingAgentIds,
    ownerContextsByAgentId,
  });
  const { succeeded, duplicates } = await writeToolAssignments({
    validated,
    organizationId,
  });
  // Duplicates changed nothing, so they fork no version.
  await AgentVersionModel.forkAgentsBestEffort(
    succeeded.map((entry) => entry.agentId),
  );
  return { succeeded, failed, duplicates };
}

function normalizeBulkAssignmentCredentialResolutionMode(params: {
  assignment: BulkAgentToolAssignment;
  toolsMap: Map<string, Tool>;
  catalogItemsMap: Map<string, InternalMcpCatalog>;
}): BulkAgentToolAssignment {
  const { assignment, toolsMap, catalogItemsMap } = params;
  if (assignment.credentialResolutionMode || !assignment.resolveAtCallTime) {
    return assignment;
  }

  const tool = toolsMap.get(assignment.toolId);
  const catalogItem = tool?.catalogId
    ? catalogItemsMap.get(tool.catalogId)
    : null;

  if (!catalogItem?.enterpriseManagedConfig) {
    return assignment;
  }

  return {
    ...assignment,
    credentialResolutionMode: "enterprise_managed",
  };
}

/**
 * The agents an install may add its tools to: each must be in the caller's
 * organization and one they may update. Shared by POST /api/mcp_server and
 * deploy_mcp_server, which take agent ids straight from the caller.
 */
export async function requireModifiableAgentIds(params: {
  userId: string;
  organizationId: string;
  agentIds: string[];
}): Promise<string[]> {
  const agentIds = [...new Set(params.agentIds)];
  if (agentIds.length === 0) return agentIds;
  const { existingAgentIds } = await assertCanModifyAgents({
    ...params,
    agentIds,
  });
  if (agentIds.some((id) => !existingAgentIds.has(id))) {
    throw new ApiError(404, "Agent not found");
  }
  return agentIds;
}

/**
 * Resolve the agents a bulk body names, dropping any the caller may not modify,
 * and return the ids that survived.
 *
 * The organization is a tenant fence, and it is load-bearing: agent ids arrive
 * straight from the request body, and the scope checks below cannot catch a
 * foreign-org agent on their own, because `requireAgentModifyPermission`
 * short-circuits for an admin and "admin" means admin of the CALLER's org.
 * Fencing here drops foreign agents from the map, so they become
 * indistinguishable from ids that do not exist.
 */
export async function assertCanModifyAgents(params: {
  userId: string;
  organizationId: string;
  agentIds: string[];
}): Promise<{
  existingAgentIds: Set<string>;
  /**
   * The same rows, reshaped for assignment validation. Returned rather than
   * re-derived because the permission check already read every field
   * `ToolOwnerContext` needs; without this, validating a statically-bound
   * assignment re-reads its agent — once per assignment, not once per agent.
   */
  ownerContextsByAgentId: Map<string, ToolOwnerContext>;
}> {
  const { userId, organizationId, agentIds } = params;

  const [agentsForPermCheck, checker] = await Promise.all([
    AgentModel.findByIdsForPermissionCheck(agentIds, organizationId),
    getAgentTypePermissionChecker({
      userId: userId,
      organizationId: organizationId,
    }),
  ]);

  for (const [agentId, agent] of agentsForPermCheck) {
    checker.require(agent.agentType, { action: "update", scope: agentId });
    requireAgentModifyPermission({
      agentId,
      action: "update",
      checker,
      agentType: agent.agentType,
    });
  }
  await assertNotManaged({
    organizationId,
    kind: "agent",
    ids: [...agentsForPermCheck.keys()],
  });

  return {
    existingAgentIds: new Set(agentsForPermCheck.keys()),
    ownerContextsByAgentId: new Map(
      [...agentsForPermCheck].map(([agentId, agent]) => [
        agentId,
        {
          // The caller's org is the right value here only because the lookup
          // above was fenced on it — every row in the map is in this tenant.
          organizationId: organizationId,
          scope: agent.scope,
          authorId: agent.authorId,
          teamIds: agent.teamIds,
        },
      ]),
    ),
  };
}

/**
 * Batch-load everything assignment validation needs and split the request into
 * assignments that may be written and those that cannot.
 *
 * Performs no writes, and reads nothing from `agent_tools` — only agents,
 * tools, catalogs, and MCP servers. That is what lets the bulk-update route run
 * this before it deletes anything: the verdict cannot change based on whether
 * the removals in the same request have been applied yet.
 */
export async function prepareToolAssignments(params: {
  assignments: BulkAgentToolAssignment[];
  existingAgentIds: Set<string>;
  ownerContextsByAgentId: Map<string, ToolOwnerContext>;
}): Promise<{
  validated: BulkAgentToolAssignment[];
  failed: { agentId: string; toolId: string; error: string }[];
}> {
  const { assignments, existingAgentIds, ownerContextsByAgentId } = params;

  const uniqueToolIds = [...new Set(assignments.map((a) => a.toolId))];
  const tools = await ToolModel.getByIds(uniqueToolIds);
  const toolsMap = new Map(tools.map((tool) => [tool.id, tool]));

  const uniqueCatalogIds = [
    ...new Set(
      tools.filter((t) => t.catalogId).map((t) => t.catalogId as string),
    ),
  ];
  const catalogItemsMap =
    uniqueCatalogIds.length > 0
      ? await InternalMcpCatalogModel.getByIds(uniqueCatalogIds)
      : new Map<string, InternalMcpCatalog>();

  const uniqueMcpServerIds = [
    ...new Set(
      assignments
        .map((a) => a.mcpServerId)
        .filter((id): id is string => id != null),
    ),
  ];
  const mcpServersBasicMap = new Map<string, PrefetchedMcpServer>();
  if (uniqueMcpServerIds.length > 0) {
    const servers = await McpServerModel.findByIdsBasic(uniqueMcpServerIds);
    for (const s of servers) {
      mcpServersBasicMap.set(s.id, s);
    }
  }

  const preFetchedData = {
    existingAgentIds,
    ownerContextsByAgentId,
    toolsMap,
    catalogItemsMap,
    mcpServersBasicMap,
  };

  const validated: typeof assignments = [];
  const failed: { agentId: string; toolId: string; error: string }[] = [];

  for (const assignment of assignments) {
    const normalizedAssignment =
      normalizeBulkAssignmentCredentialResolutionMode({
        assignment,
        toolsMap,
        catalogItemsMap,
      });
    const validationError = await validateAssignment({
      agentId: normalizedAssignment.agentId,
      toolId: normalizedAssignment.toolId,
      mcpServerId: normalizedAssignment.mcpServerId,
      preFetchedData,
      resolveAtCallTime: normalizedAssignment.resolveAtCallTime,
      credentialResolutionMode: normalizedAssignment.credentialResolutionMode,
    });
    if (validationError) {
      failed.push({
        agentId: assignment.agentId,
        toolId: assignment.toolId,
        error: validationError.error.message,
      });
    } else {
      validated.push(normalizedAssignment);
    }
  }

  return { validated, failed };
}

/**
 * Write validated assignments, splitting the model's per-row status into the
 * two buckets the API reports: anything that changed a row is `succeeded`,
 * anything that already matched is `duplicates` (which changed nothing and so
 * must not trigger a config-version fork).
 */
export async function writeToolAssignments(params: {
  validated: BulkAgentToolAssignment[];
  organizationId: string;
  tx?: Transaction;
}): Promise<{
  succeeded: { agentId: string; toolId: string }[];
  duplicates: { agentId: string; toolId: string }[];
}> {
  const bulkResults = await AgentToolModel.bulkCreateOrUpdateCredentials(
    params.validated,
    params.organizationId,
    params.tx,
  );

  const succeeded: { agentId: string; toolId: string }[] = [];
  const duplicates: { agentId: string; toolId: string }[] = [];

  for (const result of bulkResults) {
    if (result.status === "created" || result.status === "updated") {
      succeeded.push({ agentId: result.agentId, toolId: result.toolId });
    } else {
      duplicates.push({ agentId: result.agentId, toolId: result.toolId });
    }
  }

  return { succeeded, duplicates };
}

export async function inferEnterpriseManagedCredentialMode(params: {
  toolId: string;
  resolveAtCallTime?: boolean;
}): Promise<"enterprise_managed" | undefined> {
  if (!params.resolveAtCallTime) {
    return undefined;
  }

  const tool = await ToolModel.findById(params.toolId);
  if (!tool?.catalogId) {
    return undefined;
  }

  const catalogItem = await InternalMcpCatalogModel.findById(tool.catalogId, {
    expandSecrets: false,
  });

  return catalogItem?.enterpriseManagedConfig
    ? ("enterprise_managed" as const)
    : undefined;
}
