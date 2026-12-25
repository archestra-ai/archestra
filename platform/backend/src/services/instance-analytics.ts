import config from "@/config";
import logger from "@/logging";
import { InstanceUsageModel, OrganizationModel } from "@/models";
import {
  instanceEventProperties,
  postToPostHog,
} from "@/observability/posthog";
import { telemetryPreference } from "@/observability/telemetry-preference";
import type { InstanceEntityCounts } from "@/types";

const HEARTBEAT_INTERVAL_MS = 60 * 60 * 1000;
const INSTANCE_STARTED_EVENT = "instance_started";
const INSTANCE_HEARTBEAT_EVENT = "instance_heartbeat";

type Fetch = typeof fetch;

type InstanceAnalyticsConfig = {
  enabled: boolean;
  posthog: {
    key: string;
    host: string;
  };
};

class InstanceAnalyticsService {
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly options: {
      analyticsConfig?: InstanceAnalyticsConfig;
      appVersion?: string;
      fetch?: Fetch;
      now?: () => Date;
    } = {},
  ) {}

  // instance_heartbeat is a stateless hourly ping carrying the instance id;
  // dashboards count unique ids per day (DAU semantics), so restarts and
  // extra replicas can only duplicate events, never inflate the daily count.
  // Deliberately no send-once-per-day dedup state: a startup-only or
  // DB-deduped capture undercounts always-on deployments.
  async start(): Promise<void> {
    const analyticsConfig = this.getAnalyticsConfig();
    if (!analyticsConfig.enabled || !analyticsConfig.posthog.key) return;

    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        this.captureHeartbeat().catch((error) => {
          logger.warn(
            { err: error },
            "Failed to send instance analytics heartbeat",
          );
        });
      }, HEARTBEAT_INTERVAL_MS);
      this.heartbeatTimer.unref();
    }

    await this.captureHeartbeat();
  }

  stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private async captureHeartbeat(): Promise<void> {
    const analyticsConfig = this.getAnalyticsConfig();
    if (!analyticsConfig.enabled || !analyticsConfig.posthog.key) return;
    // The admin turned telemetry off in the first-run setup dialog. Checked
    // on every beat, so the hourly timer follows a later change.
    if (!(await telemetryPreference.isOptedIn())) return;

    const state = await OrganizationModel.getAnalyticsState();

    if (!state.analyticsInstanceStartedAt) {
      await this.capture({
        analyticsConfig,
        event: INSTANCE_STARTED_EVENT,
        distinctId: state.analyticsInstanceId,
      });
      await OrganizationModel.updateAnalyticsState({
        id: state.id,
        analyticsInstanceStartedAt: this.getNow(),
      });
    }

    await this.capture({
      analyticsConfig,
      event: INSTANCE_HEARTBEAT_EVENT,
      distinctId: state.analyticsInstanceId,
      extraProperties: await this.collectEntityCountProperties(),
    });
  }

  // Best effort: a failed count query must not cost us the heartbeat itself.
  private async collectEntityCountProperties(): Promise<EntityCountProperties> {
    try {
      return getEntityCountProperties(
        await InstanceUsageModel.getEntityCounts(),
      );
    } catch (error) {
      logger.warn(
        { err: error },
        "Failed to collect instance entity counts for analytics heartbeat",
      );
      return {};
    }
  }

  private async capture({
    analyticsConfig,
    event,
    distinctId,
    extraProperties,
  }: {
    analyticsConfig: InstanceAnalyticsConfig;
    event: string;
    distinctId: string;
    extraProperties?: EntityCountProperties;
  }): Promise<void> {
    await postToPostHog({
      host: analyticsConfig.posthog.host,
      path: "/capture/",
      fetchFn: this.options.fetch,
      body: {
        api_key: analyticsConfig.posthog.key,
        event,
        distinct_id: distinctId,
        properties: {
          ...extraProperties,
          ...instanceEventProperties({
            instanceId: distinctId,
            appVersion: this.options.appVersion ?? config.api.version,
          }),
        },
      },
    });
  }

  private getAnalyticsConfig(): InstanceAnalyticsConfig {
    return this.options.analyticsConfig ?? config.analytics;
  }

  private getNow(): Date {
    return this.options.now?.() ?? new Date();
  }
}

export const instanceAnalyticsService = new InstanceAnalyticsService();

/** Gauges, plus which providers and connector types are in use. */
type EntityCountProperties = Record<string, number | string[]>;

function getEntityCountProperties(
  counts: InstanceEntityCounts,
): EntityCountProperties {
  return {
    user_count: counts.users,
    team_count: counts.teams,
    agent_count: counts.agents,
    profile_count: counts.profiles,
    mcp_gateway_count: counts.mcpGateways,
    llm_proxy_count: counts.llmProxies,
    llm_provider_count: counts.llmProviders,
    virtual_api_key_count: counts.virtualApiKeys,
    mcp_server_count: counts.mcpServers,
    conversation_count: counts.conversations,
    skill_count: counts.skills,
    app_count: counts.apps,
    knowledge_base_count: counts.knowledgeBases,
    project_count: counts.projects,
    knowledge_base_connector_count: counts.knowledgeBaseConnectors,
    schedule_trigger_count: counts.scheduleTriggers,
    chatops_binding_count: counts.chatopsBindings,
    cost_export_count: counts.costExports,
    plugin_count: counts.plugins,
    environment_count: counts.environments,
    model_pool_count: counts.modelPools,
    auto_router_count: counts.autoRouters,
    agent_run_count: counts.agentRuns,
    service_account_count: counts.serviceAccounts,
    a2a_remote_agent_count: counts.a2aRemoteAgents,
    identity_provider_count: counts.identityProviders,
    limit_count: counts.limits,
    hook_count: counts.hooks,
    agent_count_user_created: counts.userCreatedAgents,
    mcp_gateway_count_user_created: counts.userCreatedMcpGateways,
    mcp_server_count_user_created: counts.userCreatedMcpServers,
    skill_count_user_created: counts.userCreatedSkills,
    app_count_user_created: counts.userCreatedApps,
    llm_providers: counts.llmProviderNames,
    knowledge_base_connector_types: counts.knowledgeBaseConnectorTypes,
    chatops_providers: counts.chatopsProviders,
  };
}
