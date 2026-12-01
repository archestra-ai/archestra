import { and, count, eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { notDeleted } from "@/database/schemas/soft-deletable-table";
import type { AgentType, InstanceEntityCounts } from "@/types";

class InstanceUsageModel {
  /**
   * Instance-wide entity counts reported with analytics heartbeats.
   */
  static async getEntityCounts(): Promise<InstanceEntityCounts> {
    // Five queries: every plain count as a scalar subquery of one statement,
    // plus the four breakdowns that return a row per kind.
    const [[totals], agentRows, llmProviderRows, connectorRows, chatopsRows] =
      await Promise.all([
        db
          .select({
            users: db.$count(schema.usersTable),
            teams: db.$count(schema.teamsTable),
            // The LLM Proxy is a singleton per organization (its `is_default`
            // row); legacy inert llm_proxy rows are excluded so the heartbeat
            // count reports logical proxies, not historical attribution anchors.
            llmProxies: db.$count(
              schema.agentsTable,
              and(
                eq(schema.agentsTable.agentType, "llm_proxy"),
                eq(schema.agentsTable.isDefault, true),
                notDeleted(schema.agentsTable),
              ),
            ),
            virtualApiKeys: db.$count(schema.virtualApiKeysTable),
            mcpServers: db.$count(
              schema.mcpServersTable,
              notDeleted(schema.mcpServersTable),
            ),
            // Deliberately NOT filtered by notDeletedConversation (unlike the
            // agent and app counts): conversations are soft-deletable, but this
            // is a usage/telemetry gauge and must stay whole — soft-deleting a
            // chat should not retroactively shrink reported instance usage. See
            // the soft-delete plan's deliberate-exclude list.
            conversations: db.$count(schema.conversationsTable),
            skills: db.$count(
              schema.skillsTable,
              notDeleted(schema.skillsTable),
            ),
            apps: db.$count(schema.appsTable, notDeleted(schema.appsTable)),
            knowledgeBases: db.$count(
              schema.knowledgeBasesTable,
              notDeleted(schema.knowledgeBasesTable),
            ),
            projects: db.$count(
              schema.projectsTable,
              notDeleted(schema.projectsTable),
            ),
            scheduleTriggers: db.$count(schema.scheduleTriggersTable),
            costExports: db.$count(schema.costExportsTable),
            plugins: db.$count(
              schema.pluginsTable,
              notDeleted(schema.pluginsTable),
            ),
            environments: db.$count(schema.environmentsTable),
            modelPools: db.$count(schema.modelPoolsTable),
            autoRouters: db.$count(schema.autoRoutersTable),
            // Every Agent Runtime turn ever started, like the conversation count.
            agentRuns: db.$count(schema.agentRunsTable),
            serviceAccounts: db.$count(schema.serviceAccountsTable),
            a2aRemoteAgents: db.$count(schema.a2aRemoteAgentsTable),
            identityProviders: db.$count(schema.identityProvidersTable),
            limits: db.$count(schema.limitsTable),
            hooks: db.$count(schema.hookFilesTable),
          })
          // One row to hang the subqueries on.
          .from(sql`(select 1) as one_row`),
        db
          .select({ agentType: schema.agentsTable.agentType, total: count() })
          .from(schema.agentsTable)
          .where(notDeleted(schema.agentsTable))
          .groupBy(schema.agentsTable.agentType),
        db
          .selectDistinct({ provider: schema.llmProviderApiKeysTable.provider })
          .from(schema.llmProviderApiKeysTable),
        db
          .select({
            connectorType: schema.knowledgeBaseConnectorsTable.connectorType,
            total: count(),
          })
          .from(schema.knowledgeBaseConnectorsTable)
          .where(notDeleted(schema.knowledgeBaseConnectorsTable))
          .groupBy(schema.knowledgeBaseConnectorsTable.connectorType),
        db
          .select({
            provider: schema.chatopsChannelBindingsTable.provider,
            total: count(),
          })
          .from(schema.chatopsChannelBindingsTable)
          .groupBy(schema.chatopsChannelBindingsTable.provider),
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
      ...totals,
      agents: agentCountsByType.agent,
      profiles: agentCountsByType.profile,
      mcpGateways: agentCountsByType.mcp_gateway,
      llmProviders: llmProviderRows.length,
      llmProviderNames: llmProviderRows.map((row) => row.provider).sort(),
      knowledgeBaseConnectors: sumTotals(connectorRows),
      knowledgeBaseConnectorTypes: connectorRows
        .map((row) => row.connectorType)
        .sort(),
      chatopsBindings: sumTotals(chatopsRows),
      chatopsProviders: chatopsRows.map((row) => row.provider).sort(),
    };
  }
}

export default InstanceUsageModel;

function sumTotals(rows: { total: number }[]): number {
  return rows.reduce((sum, row) => sum + row.total, 0);
}
