import { and, count, eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { notDeleted } from "@/database/schemas/soft-deletable-table";
import type { AgentType, InstanceEntityCounts } from "@/types";

class InstanceUsageModel {
  /**
   * Instance-wide entity counts reported with analytics heartbeats.
   */
  static async getEntityCounts(): Promise<InstanceEntityCounts> {
    const [
      [users],
      [teams],
      agentRows,
      [llmProxies],
      llmProviderRows,
      [virtualApiKeys],
      [mcpServers],
      [conversations],
      [skills],
      [apps],
      [knowledgeBases],
      [projects],
      connectorRows,
      [scheduleTriggers],
      chatopsBindingRows,
      [costExports],
      [plugins],
      [environments],
      [modelPools],
      [autoRouters],
      [agentRuns],
      [serviceAccounts],
      [a2aRemoteAgents],
      [identityProviders],
      [limits],
      [hooks],
    ] = await Promise.all([
      db.select({ total: count() }).from(schema.usersTable),
      db.select({ total: count() }).from(schema.teamsTable),
      db
        .select({ agentType: schema.agentsTable.agentType, total: count() })
        .from(schema.agentsTable)
        .where(notDeleted(schema.agentsTable))
        .groupBy(schema.agentsTable.agentType),
      // The LLM Proxy is a singleton per organization (its `is_default` row);
      // legacy inert llm_proxy rows are excluded so the heartbeat count reports logical
      // proxies, not historical attribution anchors.
      db
        .select({ total: count() })
        .from(schema.agentsTable)
        .where(
          and(
            eq(schema.agentsTable.agentType, "llm_proxy"),
            eq(schema.agentsTable.isDefault, true),
            notDeleted(schema.agentsTable),
          ),
        ),
      db
        .selectDistinct({ provider: schema.llmProviderApiKeysTable.provider })
        .from(schema.llmProviderApiKeysTable),
      db.select({ total: count() }).from(schema.virtualApiKeysTable),
      db
        .select({ total: count() })
        .from(schema.mcpServersTable)
        .where(notDeleted(schema.mcpServersTable)),
      // Deliberately NOT filtered by notDeletedConversation (unlike the agent
      // and app counts above): conversations are soft-deletable, but this is a
      // usage/telemetry gauge and must stay whole — soft-deleting a chat should
      // not retroactively shrink reported instance usage. See the soft-delete
      // plan's deliberate-exclude list.
      db.select({ total: count() }).from(schema.conversationsTable),
      db
        .select({ total: count() })
        .from(schema.skillsTable)
        .where(notDeleted(schema.skillsTable)),
      db
        .select({ total: count() })
        .from(schema.appsTable)
        .where(notDeleted(schema.appsTable)),
      db
        .select({ total: count() })
        .from(schema.knowledgeBasesTable)
        .where(notDeleted(schema.knowledgeBasesTable)),
      db
        .select({ total: count() })
        .from(schema.projectsTable)
        .where(notDeleted(schema.projectsTable)),
      db
        .select({
          connectorType: schema.knowledgeBaseConnectorsTable.connectorType,
          total: count(),
        })
        .from(schema.knowledgeBaseConnectorsTable)
        .where(notDeleted(schema.knowledgeBaseConnectorsTable))
        .groupBy(schema.knowledgeBaseConnectorsTable.connectorType),
      db.select({ total: count() }).from(schema.scheduleTriggersTable),
      db
        .select({
          provider: schema.chatopsChannelBindingsTable.provider,
          total: count(),
        })
        .from(schema.chatopsChannelBindingsTable)
        .groupBy(schema.chatopsChannelBindingsTable.provider),
      db.select({ total: count() }).from(schema.costExportsTable),
      db
        .select({ total: count() })
        .from(schema.pluginsTable)
        .where(notDeleted(schema.pluginsTable)),
      db.select({ total: count() }).from(schema.environmentsTable),
      db.select({ total: count() }).from(schema.modelPoolsTable),
      db.select({ total: count() }).from(schema.autoRoutersTable),
      // Every Agent Runtime turn ever started, like the conversation count.
      db.select({ total: count() }).from(schema.agentRunsTable),
      db.select({ total: count() }).from(schema.serviceAccountsTable),
      db.select({ total: count() }).from(schema.a2aRemoteAgentsTable),
      db.select({ total: count() }).from(schema.identityProvidersTable),
      db.select({ total: count() }).from(schema.limitsTable),
      db.select({ total: count() }).from(schema.hookFilesTable),
    ]);

    const agentCountsByType: Record<AgentType, number> = {
      profile: 0,
      mcp_gateway: 0,
      llm_proxy: 0,
      agent: 0,
    };
    for (const row of agentRows) {
      agentCountsByType[row.agentType] = row.total;
    }

    return {
      users: users?.total ?? 0,
      teams: teams?.total ?? 0,
      agents: agentCountsByType.agent,
      profiles: agentCountsByType.profile,
      mcpGateways: agentCountsByType.mcp_gateway,
      llmProxies: llmProxies?.total ?? 0,
      llmProviders: llmProviderRows.length,
      llmProviderNames: llmProviderRows.map((row) => row.provider).sort(),
      virtualApiKeys: virtualApiKeys?.total ?? 0,
      mcpServers: mcpServers?.total ?? 0,
      conversations: conversations?.total ?? 0,
      skills: skills?.total ?? 0,
      apps: apps?.total ?? 0,
      knowledgeBases: knowledgeBases?.total ?? 0,
      projects: projects?.total ?? 0,
      knowledgeBaseConnectors: sumTotals(connectorRows),
      knowledgeBaseConnectorTypes: connectorRows
        .map((row) => row.connectorType)
        .sort(),
      scheduleTriggers: scheduleTriggers?.total ?? 0,
      chatopsBindings: sumTotals(chatopsBindingRows),
      chatopsProviders: chatopsBindingRows.map((row) => row.provider).sort(),
      costExports: costExports?.total ?? 0,
      plugins: plugins?.total ?? 0,
      environments: environments?.total ?? 0,
      modelPools: modelPools?.total ?? 0,
      autoRouters: autoRouters?.total ?? 0,
      agentRuns: agentRuns?.total ?? 0,
      serviceAccounts: serviceAccounts?.total ?? 0,
      a2aRemoteAgents: a2aRemoteAgents?.total ?? 0,
      identityProviders: identityProviders?.total ?? 0,
      limits: limits?.total ?? 0,
      hooks: hooks?.total ?? 0,
    };
  }
}

export default InstanceUsageModel;

function sumTotals(rows: { total: number }[]): number {
  return rows.reduce((sum, row) => sum + row.total, 0);
}
