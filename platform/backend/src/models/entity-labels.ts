import { and, eq, isNull, sql } from "drizzle-orm";
import { schema } from "@/database";
import { createEntityLabelModel, type EntityLabelModel } from "./entity-label";
import { buildOrganizationLimitScopeCondition } from "./limit";

/**
 * Label models for every entity that carries labels but has no bespoke label
 * model of its own. Each entry is the junction table plus the rule for which
 * rows an organization is allowed to see, which is all
 * `createEntityLabelModel` needs.
 *
 * Agents, apps, MCP catalog entries and teams keep their own hand-written
 * models (`agent-label.ts` and friends) because callers already depend on
 * their entity-specific method names.
 */

export const SkillLabelModel = createEntityLabelModel({
  junction: {
    table: schema.skillLabelsTable,
    keyId: schema.skillLabelsTable.keyId,
    valueId: schema.skillLabelsTable.valueId,
  },
  ownerIdColumn: schema.skillLabelsTable.skillId,
  ownerIdKey: "skillId",
  owner: {
    table: schema.skillsTable,
    idColumn: schema.skillsTable.id,
    organizationScope: (organizationId) =>
      and(
        eq(schema.skillsTable.organizationId, organizationId),
        isNull(schema.skillsTable.deletedAt),
      ),
  },
});

export const KnowledgeBaseLabelModel = createEntityLabelModel({
  junction: {
    table: schema.knowledgeBaseLabelsTable,
    keyId: schema.knowledgeBaseLabelsTable.keyId,
    valueId: schema.knowledgeBaseLabelsTable.valueId,
  },
  ownerIdColumn: schema.knowledgeBaseLabelsTable.knowledgeBaseId,
  ownerIdKey: "knowledgeBaseId",
  owner: {
    table: schema.knowledgeBasesTable,
    idColumn: schema.knowledgeBasesTable.id,
    organizationScope: (organizationId) =>
      and(
        eq(schema.knowledgeBasesTable.organizationId, organizationId),
        isNull(schema.knowledgeBasesTable.deletedAt),
      ),
  },
});

export const KbFileLabelModel = createEntityLabelModel({
  junction: {
    table: schema.kbFileLabelsTable,
    keyId: schema.kbFileLabelsTable.keyId,
    valueId: schema.kbFileLabelsTable.valueId,
  },
  ownerIdColumn: schema.kbFileLabelsTable.fileId,
  ownerIdKey: "fileId",
  owner: {
    table: schema.kbFilesTable,
    idColumn: schema.kbFilesTable.id,
    organizationScope: (organizationId) =>
      eq(schema.kbFilesTable.organizationId, organizationId),
  },
});

export const KnowledgeBaseConnectorLabelModel = createEntityLabelModel({
  junction: {
    table: schema.knowledgeBaseConnectorLabelsTable,
    keyId: schema.knowledgeBaseConnectorLabelsTable.keyId,
    valueId: schema.knowledgeBaseConnectorLabelsTable.valueId,
  },
  ownerIdColumn: schema.knowledgeBaseConnectorLabelsTable.connectorId,
  ownerIdKey: "connectorId",
  owner: {
    table: schema.knowledgeBaseConnectorsTable,
    idColumn: schema.knowledgeBaseConnectorsTable.id,
    organizationScope: (organizationId) =>
      and(
        eq(schema.knowledgeBaseConnectorsTable.organizationId, organizationId),
        isNull(schema.knowledgeBaseConnectorsTable.deletedAt),
      ),
  },
});

export const LimitLabelModel = createEntityLabelModel({
  junction: {
    table: schema.limitLabelsTable,
    keyId: schema.limitLabelsTable.keyId,
    valueId: schema.limitLabelsTable.valueId,
  },
  ownerIdColumn: schema.limitLabelsTable.limitId,
  ownerIdKey: "limitId",
  owner: {
    table: schema.limitsTable,
    idColumn: schema.limitsTable.id,
    // `limits` has no organization column: a limit belongs to the organization
    // of the entity it targets, so scoping reuses the same predicate the limit
    // listing endpoint uses.
    organizationScope: (organizationId) =>
      buildOrganizationLimitScopeCondition(organizationId),
  },
});

/**
 * The labels one organization keeps on models. The model catalog is shared by
 * the deployment, so the organization lives on each label row rather than on
 * the model, and every read and write goes through it.
 */
export function modelLabelsFor(organizationId: string): EntityLabelModel {
  return createEntityLabelModel({
    junction: {
      table: schema.modelLabelsTable,
      keyId: schema.modelLabelsTable.keyId,
      valueId: schema.modelLabelsTable.valueId,
    },
    ownerIdColumn: schema.modelLabelsTable.modelId,
    ownerIdKey: "modelId",
    owner: {
      table: schema.modelsTable,
      idColumn: schema.modelsTable.id,
      organizationScope: (scopeOrganizationId) =>
        eq(schema.modelLabelsTable.organizationId, scopeOrganizationId),
    },
    junctionOrganization: {
      column: schema.modelLabelsTable.organizationId,
      key: "organizationId",
      organizationId,
    },
  });
}

export const LlmProviderApiKeyLabelModel = createEntityLabelModel({
  junction: {
    table: schema.llmProviderApiKeyLabelsTable,
    keyId: schema.llmProviderApiKeyLabelsTable.keyId,
    valueId: schema.llmProviderApiKeyLabelsTable.valueId,
  },
  ownerIdColumn: schema.llmProviderApiKeyLabelsTable.apiKeyId,
  ownerIdKey: "apiKeyId",
  owner: {
    table: schema.llmProviderApiKeysTable,
    idColumn: schema.llmProviderApiKeysTable.id,
    organizationScope: (organizationId) =>
      eq(schema.llmProviderApiKeysTable.organizationId, organizationId),
  },
});

export const VirtualApiKeyLabelModel = createEntityLabelModel({
  junction: {
    table: schema.virtualApiKeyLabelsTable,
    keyId: schema.virtualApiKeyLabelsTable.keyId,
    valueId: schema.virtualApiKeyLabelsTable.valueId,
  },
  ownerIdColumn: schema.virtualApiKeyLabelsTable.virtualApiKeyId,
  ownerIdKey: "virtualApiKeyId",
  owner: {
    table: schema.virtualApiKeysTable,
    idColumn: schema.virtualApiKeysTable.id,
    organizationScope: (organizationId) =>
      eq(schema.virtualApiKeysTable.organizationId, organizationId),
  },
});

export const PluginLabelModel = createEntityLabelModel({
  junction: {
    table: schema.pluginLabelsTable,
    keyId: schema.pluginLabelsTable.keyId,
    valueId: schema.pluginLabelsTable.valueId,
  },
  ownerIdColumn: schema.pluginLabelsTable.pluginId,
  ownerIdKey: "pluginId",
  owner: {
    table: schema.pluginsTable,
    idColumn: schema.pluginsTable.id,
    organizationScope: (organizationId) =>
      and(
        eq(schema.pluginsTable.organizationId, organizationId),
        isNull(schema.pluginsTable.deletedAt),
      ),
  },
});

export const ProjectLabelModel = createEntityLabelModel({
  junction: {
    table: schema.projectLabelsTable,
    keyId: schema.projectLabelsTable.keyId,
    valueId: schema.projectLabelsTable.valueId,
  },
  ownerIdColumn: schema.projectLabelsTable.projectId,
  ownerIdKey: "projectId",
  owner: {
    table: schema.projectsTable,
    idColumn: schema.projectsTable.id,
    organizationScope: (organizationId) =>
      and(
        eq(schema.projectsTable.organizationId, organizationId),
        isNull(schema.projectsTable.deletedAt),
      ),
  },
});

export const ServiceAccountLabelModel = createEntityLabelModel({
  junction: {
    table: schema.serviceAccountLabelsTable,
    keyId: schema.serviceAccountLabelsTable.keyId,
    valueId: schema.serviceAccountLabelsTable.valueId,
  },
  ownerIdColumn: schema.serviceAccountLabelsTable.serviceAccountId,
  ownerIdKey: "serviceAccountId",
  owner: {
    table: schema.serviceAccountsTable,
    idColumn: schema.serviceAccountsTable.id,
    organizationScope: (organizationId) =>
      eq(schema.serviceAccountsTable.organizationId, organizationId),
  },
});

export const OauthClientLabelModel = createEntityLabelModel({
  junction: {
    table: schema.oauthClientLabelsTable,
    keyId: schema.oauthClientLabelsTable.keyId,
    valueId: schema.oauthClientLabelsTable.valueId,
  },
  ownerIdColumn: schema.oauthClientLabelsTable.clientId,
  ownerIdKey: "clientId",
  owner: {
    table: schema.oauthClientsTable,
    idColumn: schema.oauthClientsTable.id,
    // better-auth owns this table, so the organization lives in its JSON
    // metadata rather than a column — the same predicate the OAuth client
    // models use to scope their listings.
    organizationScope: (organizationId) =>
      sql`${schema.oauthClientsTable.metadata}->>'organizationId' = ${organizationId}`,
  },
});

export const EnvironmentLabelModel = createEntityLabelModel({
  junction: {
    table: schema.environmentLabelsTable,
    keyId: schema.environmentLabelsTable.keyId,
    valueId: schema.environmentLabelsTable.valueId,
  },
  ownerIdColumn: schema.environmentLabelsTable.environmentId,
  ownerIdKey: "environmentId",
  owner: {
    table: schema.environmentsTable,
    idColumn: schema.environmentsTable.id,
    organizationScope: (organizationId) =>
      eq(schema.environmentsTable.organizationId, organizationId),
  },
});

/**
 * Agents, apps, MCP catalog entries and teams write their labels through their
 * own hand-written models (see the note at the top). These instances exist for
 * the lookups those models lack, such as `findOwnersWithLabel` for the IaC
 * lock; do not sync labels through them.
 */
export const AgentEntityLabelModel = createEntityLabelModel({
  junction: {
    table: schema.agentLabelsTable,
    keyId: schema.agentLabelsTable.keyId,
    valueId: schema.agentLabelsTable.valueId,
  },
  ownerIdColumn: schema.agentLabelsTable.agentId,
  ownerIdKey: "agentId",
  owner: {
    table: schema.agentsTable,
    idColumn: schema.agentsTable.id,
    organizationScope: (organizationId) =>
      and(
        eq(schema.agentsTable.organizationId, organizationId),
        isNull(schema.agentsTable.deletedAt),
      ),
  },
});

export const AppEntityLabelModel = createEntityLabelModel({
  junction: {
    table: schema.appLabelsTable,
    keyId: schema.appLabelsTable.keyId,
    valueId: schema.appLabelsTable.valueId,
  },
  ownerIdColumn: schema.appLabelsTable.appId,
  ownerIdKey: "appId",
  owner: {
    table: schema.appsTable,
    idColumn: schema.appsTable.id,
    organizationScope: (organizationId) =>
      and(
        eq(schema.appsTable.organizationId, organizationId),
        isNull(schema.appsTable.deletedAt),
      ),
  },
});

export const McpCatalogEntityLabelModel = createEntityLabelModel({
  junction: {
    table: schema.mcpCatalogLabelsTable,
    keyId: schema.mcpCatalogLabelsTable.keyId,
    valueId: schema.mcpCatalogLabelsTable.valueId,
  },
  ownerIdColumn: schema.mcpCatalogLabelsTable.catalogId,
  ownerIdKey: "catalogId",
  owner: {
    table: schema.internalMcpCatalogTable,
    idColumn: schema.internalMcpCatalogTable.id,
    organizationScope: (organizationId) =>
      and(
        eq(schema.internalMcpCatalogTable.organizationId, organizationId),
        isNull(schema.internalMcpCatalogTable.deletedAt),
      ),
  },
});

export const TeamEntityLabelModel = createEntityLabelModel({
  junction: {
    table: schema.teamLabelsTable,
    keyId: schema.teamLabelsTable.keyId,
    valueId: schema.teamLabelsTable.valueId,
  },
  ownerIdColumn: schema.teamLabelsTable.teamId,
  ownerIdKey: "teamId",
  owner: {
    table: schema.teamsTable,
    idColumn: schema.teamsTable.id,
    organizationScope: (organizationId) =>
      eq(schema.teamsTable.organizationId, organizationId),
  },
});

// Runtime credential definitions, keyed by the definition id (routes use its key).
export const CredentialDefinitionLabelModel = createEntityLabelModel({
  junction: {
    table: schema.credentialDefinitionLabelsTable,
    keyId: schema.credentialDefinitionLabelsTable.keyId,
    valueId: schema.credentialDefinitionLabelsTable.valueId,
  },
  ownerIdColumn: schema.credentialDefinitionLabelsTable.credentialDefinitionId,
  ownerIdKey: "credentialDefinitionId",
  owner: {
    table: schema.runtimeCredentialDefinitionsTable,
    idColumn: schema.runtimeCredentialDefinitionsTable.id,
    organizationScope: (organizationId) =>
      eq(
        schema.runtimeCredentialDefinitionsTable.organizationId,
        organizationId,
      ),
  },
});

// Custom roles only: predefined roles are not rows.
export const OrganizationRoleLabelModel = createEntityLabelModel({
  junction: {
    table: schema.organizationRoleLabelsTable,
    keyId: schema.organizationRoleLabelsTable.keyId,
    valueId: schema.organizationRoleLabelsTable.valueId,
  },
  ownerIdColumn: schema.organizationRoleLabelsTable.roleId,
  ownerIdKey: "roleId",
  owner: {
    table: schema.organizationRolesTable,
    idColumn: schema.organizationRolesTable.id,
    organizationScope: (organizationId) =>
      eq(schema.organizationRolesTable.organizationId, organizationId),
  },
});

// Schedule triggers.
export const ScheduleTriggerLabelModel = createEntityLabelModel({
  junction: {
    table: schema.scheduleTriggerLabelsTable,
    keyId: schema.scheduleTriggerLabelsTable.keyId,
    valueId: schema.scheduleTriggerLabelsTable.valueId,
  },
  ownerIdColumn: schema.scheduleTriggerLabelsTable.scheduleTriggerId,
  ownerIdKey: "scheduleTriggerId",
  owner: {
    table: schema.scheduleTriggersTable,
    idColumn: schema.scheduleTriggersTable.id,
    organizationScope: (organizationId) =>
      eq(schema.scheduleTriggersTable.organizationId, organizationId),
  },
});

// An agent's Slack bot. The bot has no row of its own, so its labels are keyed
// by the agent; whoever deletes the bot clears them (`syncLabels(agentId, [])`).
export const SlackAgentBotLabelModel = createEntityLabelModel({
  junction: {
    table: schema.slackAgentBotLabelsTable,
    keyId: schema.slackAgentBotLabelsTable.keyId,
    valueId: schema.slackAgentBotLabelsTable.valueId,
  },
  ownerIdColumn: schema.slackAgentBotLabelsTable.agentId,
  ownerIdKey: "agentId",
  owner: {
    table: schema.agentsTable,
    idColumn: schema.agentsTable.id,
    organizationScope: (organizationId) =>
      eq(schema.agentsTable.organizationId, organizationId),
  },
});
