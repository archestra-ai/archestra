import { BUILT_IN_CATALOG_IDS } from "@archestra/shared";
import {
  and,
  count,
  eq,
  isNull,
  ne,
  notInArray,
  notLike,
  or,
  sql,
} from "drizzle-orm";
import db, { schema } from "@/database";
import { notDeleted } from "@/database/schemas/soft-deletable-table";
import { DEFAULT_APP_TEMPLATE_ID_PREFIX } from "@/services/apps/default-apps";
import {
  ARCHESTRA_DOCS_CATALOG_ID,
  OPENAPPA_DOCS_CATALOG_ID,
} from "@/services/docs-mcp-tool-names";
import { SRE_CATALOG_ID } from "@/services/sre-agent/definition";
import type { AgentType, InstanceEntityCounts } from "@/types";
import {
  PERSONAL_CHAT_AGENT_DESCRIPTION,
  PERSONAL_CHAT_AGENT_NAME,
} from "./agent";

/** Built-in catalog entries and those the platform installs on its own. */
const SEEDED_MCP_CATALOG_IDS = [
  ...BUILT_IN_CATALOG_IDS,
  ARCHESTRA_DOCS_CATALOG_ID,
  OPENAPPA_DOCS_CATALOG_ID,
  SRE_CATALOG_ID,
];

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
            // User-created counts: the same entities minus what the platform
            // seeds by itself, so dashboards are not inflated by defaults.
            userCreatedAgents: db.$count(
              schema.agentsTable,
              and(
                eq(schema.agentsTable.agentType, "agent"),
                notDeleted(schema.agentsTable),
                // Built-in agents (OpenAPPA config, compaction, titles, app
                // runtime, SRE).
                eq(schema.agentsTable.builtIn, false),
                // Each member's seeded "My Assistant", which has no marker
                // column. A renamed or re-described one counts as the user's.
                or(
                  ne(schema.agentsTable.name, PERSONAL_CHAT_AGENT_NAME),
                  isNull(schema.agentsTable.description),
                  ne(
                    schema.agentsTable.description,
                    PERSONAL_CHAT_AGENT_DESCRIPTION,
                  ),
                ),
              ),
            ),
            userCreatedMcpGateways: db.$count(
              schema.agentsTable,
              and(
                eq(schema.agentsTable.agentType, "mcp_gateway"),
                eq(schema.agentsTable.isPersonalGateway, false),
                notDeleted(schema.agentsTable),
              ),
            ),
            userCreatedMcpServers: db.$count(
              schema.mcpServersTable,
              and(
                // Every app (demo apps included) gets a backing install of its
                // own; apps are counted separately.
                ne(schema.mcpServersTable.serverType, "app"),
                notInArray(
                  schema.mcpServersTable.catalogId,
                  SEEDED_MCP_CATALOG_IDS,
                ),
                notDeleted(schema.mcpServersTable),
              ),
            ),
            userCreatedSkills: db.$count(
              schema.skillsTable,
              and(
                ne(schema.skillsTable.sourceType, "built_in"),
                notDeleted(schema.skillsTable),
              ),
            ),
            userCreatedApps: db.$count(
              schema.appsTable,
              and(
                or(
                  isNull(schema.appsTable.templateId),
                  notLike(
                    schema.appsTable.templateId,
                    `${DEFAULT_APP_TEMPLATE_ID_PREFIX}%`,
                  ),
                ),
                notDeleted(schema.appsTable),
              ),
            ),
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
