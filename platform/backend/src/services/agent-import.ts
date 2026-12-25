import { and, eq, isNull } from "drizzle-orm";
import { labelsForCopy } from "@/auth/iac-managed-lock";
import db, { schema } from "@/database";
import { knowledgeSourceAccessControlService } from "@/knowledge-base";
import logger from "@/logging";
import {
  AgentModel,
  AgentToolModel,
  AgentVersionModel,
  KnowledgeBaseConnectorModel,
  KnowledgeBaseModel,
} from "@/models";
import {
  assignToolToAgent,
  validateAssignment,
} from "@/services/agent-tool-assignment";
import type { Agent } from "@/types";
import { ApiError } from "@/types";
import {
  type AgentExportPayload,
  AgentExportPayloadSchema,
  type ImportWarning,
} from "@/types/agent-export";

/**
 * Result of an agent import operation.
 */
type ImportResult = {
  agent: Agent;
  warnings: ImportWarning[];
};

/**
 * Import an agent from a portable JSON payload.
 *
 * Design principles:
 * - Always create with `personal` scope (security: prevent privilege escalation)
 * - Resolve all references by human-readable names, not UUIDs
 * - Never fail on missing tools/KBs/connectors/delegations — return soft warnings
 * - Append `(imported)` to agent name if a collision is detected
 * - `llmApiKeyId` and `identityProviderId` are explicitly set to null (not portable)
 */
export async function importAgentFromPayload(
  payload: AgentExportPayload,
  userId: string,
  organizationId: string,
): Promise<ImportResult> {
  const warnings: ImportWarning[] = [];

  // 1. Validate payload against schema
  const parsed = AgentExportPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw new ApiError(
      400,
      `Invalid import payload: ${parsed.error.issues.map((i) => i.message).join(", ")}`,
    );
  }
  const data = parsed.data;

  // 2. Version check
  if (data.version !== "1") {
    throw new ApiError(
      400,
      `Unsupported import version "${data.version}". Only version "1" is supported.`,
    );
  }

  // 3. Resolve name (deduplicate if collision)
  const agentName = await resolveAgentName(data.agent.name, organizationId);

  // 4. Resolve labels. An import is a copy: no code declared it, so it does
  // not carry the organization's IaC-managed label.
  const labels = await labelsForCopy(
    organizationId,
    data.labels.map((l) => ({ key: l.key, value: l.value })),
  );

  // 5. Resolve knowledge bases (by name)
  const knowledgeBaseIds = await resolveKnowledgeBases({
    kbRefs: data.knowledgeBases,
    organizationId,
    userId,
    warnings,
  });

  // 6. Resolve connectors (by name + type + user visibility)
  const knowledgeSourceAccess =
    await knowledgeSourceAccessControlService.buildAccessControlContext({
      userId,
      organizationId,
    });
  const connectorIds = await resolveConnectors(
    data.connectors,
    organizationId,
    knowledgeSourceAccess,
    warnings,
  );

  // 7. Create the agent. An All-tools agent is created in Custom mode first
  // and flipped in step 8b: the flip's exclusion pre-fill must see the
  // payload's tool assignments (step 8) so an assigned built-in is not
  // pre-excluded, and creating Custom-first keeps the agent fail-closed
  // (assigned-tools-only) if import aborts before the flip.
  const enableAllToolsAfterImport = data.agent.accessAllTools === true;
  const agent = await AgentModel.create(
    {
      name: agentName,
      agentType: "agent",
      description: data.agent.description,
      systemPrompt: data.agent.systemPrompt,
      icon: data.agent.icon,
      scope: "personal", // Always personal on import
      toolExposureMode: data.agent.toolExposureMode,
      missingCredentialBehavior:
        data.agent.missingCredentialBehavior ?? "allow",
      accessAllTools: enableAllToolsAfterImport
        ? false
        : data.agent.accessAllTools,
      llmApiKeyId: null,
      identityProviderId: null,
      incomingEmailEnabled: data.agent.incomingEmailEnabled,
      incomingEmailSecurityMode: data.agent.incomingEmailSecurityMode,
      incomingEmailAllowedDomain: data.agent.incomingEmailAllowedDomain,
      passthroughHeaders: data.agent.passthroughHeaders,
      organizationId,
      teams: [],
      labels,
      knowledgeBaseIds,
      connectorIds,
      suggestedPrompts: data.suggestedPrompts,
    },
    userId,
    // The payload's tools (step 8) are the imported agent's authoritative
    // assignment set; don't let create's default assignment force built-ins the
    // payload lacked onto the imported agent.
    { skipCreationDefaultTools: true },
  );

  // 8. Resolve and assign tools (after agent creation)
  await resolveAndAssignTools(data.tools, agent.id, warnings);

  // 8b. Flip an All-tools agent on now that its assignments exist. The switch
  // pre-fills the exclusion list (unassigned built-ins get pre-excluded,
  // assigned ones stay reachable) and commits the flip + pre-fill in one
  // transaction. Exclusions are not part of the export format, so the pre-fill
  // is the imported agent's entire starting set.
  if (enableAllToolsAfterImport) {
    await AgentModel.update(agent.id, { accessAllTools: true });
  }

  // 9. Resolve and assign delegations (after agent creation)
  await resolveAndAssignDelegations(
    data.delegations,
    agent.id,
    userId,
    organizationId,
    warnings,
  );

  // Re-fetch the fully populated agent to return
  const populatedAgent = await AgentModel.findById(agent.id, userId, true);

  return {
    agent: populatedAgent ?? agent,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Resolve agent name with deduplication.
 * If an agent with the same name already exists in the org, append ` (imported)`.
 * If that also exists, append ` (imported 2)`, ` (imported 3)`, etc.
 */
async function resolveAgentName(
  requestedName: string,
  organizationId: string,
): Promise<string> {
  const existing = await AgentModel.activeNameExistsInOrganization({
    name: requestedName,
    organizationId,
  });

  if (!existing) {
    return requestedName;
  }

  // Try with (imported) suffix, then (imported 2), (imported 3), etc.
  let candidate = `${requestedName} (imported)`;

  for (let counter = 2; counter <= 100; counter++) {
    const dup = await AgentModel.activeNameExistsInOrganization({
      name: candidate,
      organizationId,
    });

    if (!dup) {
      return candidate;
    }

    candidate = `${requestedName} (imported ${counter})`;
  }

  // Safety valve — extremely unlikely to reach 100 collisions
  return `${requestedName} (imported ${Date.now()})`;
}

/**
 * Resolve tool references by catalog name + tool name.
 * Creates agent_tools assignments for all resolved tools.
 * Adds warnings for tools that can't be found.
 */
async function resolveAndAssignTools(
  toolRefs: AgentExportPayload["tools"],
  agentId: string,
  warnings: ImportWarning[],
): Promise<void> {
  if (toolRefs.length === 0) return;

  for (const ref of toolRefs) {
    const tool = await findToolByReference(ref);

    if (!tool) {
      const location = ref.catalogName
        ? `catalog "${ref.catalogName}"`
        : "local registry";
      warnings.push({
        type: "tool",
        name: ref.toolName,
        message: `Tool "${ref.toolName}" not found in ${location}. Install the MCP server or discover the tool via proxy to assign it.`,
      });
      continue;
    }

    const validationError = await validateAssignment({
      agentId,
      toolId: tool.id,
      credentialResolutionMode: ref.credentialResolutionMode,
    });

    if (validationError) {
      warnings.push({
        type: "tool",
        name: ref.toolName,
        message: `Tool "${ref.toolName}" could not be assigned: ${validationError.error.message}`,
      });
      continue;
    }

    try {
      const result = await assignToolToAgent({
        agentId,
        toolId: tool.id,
        credentialResolutionMode: ref.credentialResolutionMode,
        // An import is one action; it forks once after the whole tool set
        // lands rather than once per tool.
        deferVersionFork: true,
      });

      if (result && result !== "duplicate" && result !== "updated") {
        warnings.push({
          type: "tool",
          name: ref.toolName,
          message: `Tool "${ref.toolName}" could not be assigned: ${result.error.message}`,
        });
      }
    } catch (error) {
      logger.warn(
        { agentId, toolName: ref.toolName, error: String(error) },
        "Failed to assign tool during import",
      );
      warnings.push({
        type: "tool",
        name: ref.toolName,
        message: `Tool "${ref.toolName}" could not be assigned due to an unexpected error.`,
      });
    }
  }

  await AgentVersionModel.forkIfChangedBestEffort(agentId);
}

/**
 * Find a tool by its portable reference (catalog name + tool name).
 */
async function findToolByReference(ref: {
  toolName: string;
  catalogName: string | null;
}): Promise<{ id: string } | null> {
  if (ref.catalogName) {
    // Look up tool by catalog name + tool name
    const result = await db
      .select({ id: schema.toolsTable.id })
      .from(schema.toolsTable)
      .innerJoin(
        schema.internalMcpCatalogTable,
        eq(schema.toolsTable.catalogId, schema.internalMcpCatalogTable.id),
      )
      .where(
        and(
          eq(schema.toolsTable.name, ref.toolName),
          eq(schema.internalMcpCatalogTable.name, ref.catalogName),
        ),
      )
      .limit(1);

    if (result.length > 0) {
      return result[0];
    }
  }

  // Fallback: look up by name only (for proxy-sniffed tools or when catalog lookup fails)
  const result = await db
    .select({ id: schema.toolsTable.id })
    .from(schema.toolsTable)
    .where(
      and(
        eq(schema.toolsTable.name, ref.toolName),
        isNull(schema.toolsTable.delegateToAgentId),
        isNull(schema.toolsTable.delegateToA2aConnectionId),
      ),
    )
    .limit(1);

  return result[0] ?? null;
}

/**
 * Resolve delegations by target agent name in the same organization.
 * Uses AgentToolModel.assignDelegation() to create the delegation tool + assignment.
 */
async function resolveAndAssignDelegations(
  delegationRefs: AgentExportPayload["delegations"],
  agentId: string,
  userId: string,
  organizationId: string,
  warnings: ImportWarning[],
): Promise<void> {
  if (delegationRefs.length === 0) return;

  for (const ref of delegationRefs) {
    const targetAgentId = await AgentModel.findActiveIdByNameInOrganization({
      name: ref.targetAgentName,
      organizationId,
      agentType: "agent",
    });

    if (!targetAgentId) {
      warnings.push({
        type: "delegation",
        name: ref.targetAgentName,
        message: `Delegation target agent "${ref.targetAgentName}" not found in this organization. Create it first, then add the delegation manually.`,
      });
      continue;
    }

    // Enforce delegation visibility for non-admin users by using the same
    // team-filtered agent lookup pattern used in other routes.
    const accessibleTarget = await AgentModel.findById(
      targetAgentId,
      userId,
      false,
    );
    if (!accessibleTarget) {
      warnings.push({
        type: "delegation",
        name: ref.targetAgentName,
        message: `Delegation target agent "${ref.targetAgentName}" is not accessible to the importing user.`,
      });
      continue;
    }

    try {
      await AgentToolModel.assignDelegation({
        agentId: agentId,
        targetAgentId: targetAgentId,
      });
    } catch (error) {
      logger.warn(
        { agentId, targetAgentName: ref.targetAgentName, error: String(error) },
        "Failed to assign delegation during import",
      );
    }
  }
}

/**
 * Resolve knowledge bases by name in the organization.
 * Returns the IDs of found KBs and adds warnings for missing ones.
 */
async function resolveKnowledgeBases({
  kbRefs,
  organizationId,
  userId,
  warnings,
}: {
  kbRefs: AgentExportPayload["knowledgeBases"];
  organizationId: string;
  userId: string;
  warnings: ImportWarning[];
}): Promise<string[]> {
  if (kbRefs.length === 0) return [];

  const resolvedIds: string[] = [];
  const access =
    await knowledgeSourceAccessControlService.buildAccessControlContext({
      userId,
      organizationId,
    });

  for (const ref of kbRefs) {
    const kb = await KnowledgeBaseModel.findByName(ref.name, organizationId);

    if (
      !kb ||
      !knowledgeSourceAccessControlService.canAccessKnowledgeBase(access, kb)
    ) {
      warnings.push({
        type: "knowledgeBase",
        name: ref.name,
        message: `Knowledge base "${ref.name}" not found in this organization. Create it first, then assign it to the agent manually.`,
      });
      continue;
    }

    resolvedIds.push(kb.id);
  }

  return resolvedIds;
}

/**
 * Resolve connectors by name + type in the organization.
 * Returns the IDs of found connectors and adds warnings for missing ones.
 */
async function resolveConnectors(
  connectorRefs: AgentExportPayload["connectors"],
  organizationId: string,
  access: Awaited<
    ReturnType<
      typeof knowledgeSourceAccessControlService.buildAccessControlContext
    >
  >,
  warnings: ImportWarning[],
): Promise<string[]> {
  if (connectorRefs.length === 0) return [];

  const resolvedIds: string[] = [];

  for (const ref of connectorRefs) {
    const connector = await KnowledgeBaseConnectorModel.findByNameAndType(
      ref.name,
      ref.connectorType,
      organizationId,
    );

    if (!connector) {
      warnings.push({
        type: "connector",
        name: ref.name,
        message: `Connector "${ref.name}" (type: ${ref.connectorType}) not found in this organization. Configure it first, then assign it to the agent manually.`,
      });
      continue;
    }

    if (
      !knowledgeSourceAccessControlService.canAccessConnector(access, connector)
    ) {
      warnings.push({
        type: "connector",
        name: ref.name,
        message: `Connector "${ref.name}" (type: ${ref.connectorType}) is not accessible to the importing user.`,
      });
      continue;
    }

    resolvedIds.push(connector.id);
  }

  return resolvedIds;
}
