import AgentLabelModel from "@/models/agent-label";
import AuditLogModel from "@/models/audit-log";
import * as metrics from "./metrics";
import { initializeActiveUsersMetrics } from "./metrics/active-users";
import { agentRuntimeHealthMetrics } from "./metrics/agent-runtime-health";

export async function initializeObservabilityMetrics(params?: {
  includeMcpMetrics?: boolean;
  includeAgentRunMetrics?: boolean;
}): Promise<string[]> {
  const { includeMcpMetrics = true, includeAgentRunMetrics = true } =
    params ?? {};
  const labelKeys = await AgentLabelModel.getAllKeys();

  metrics.llm.initializeMetrics(labelKeys);
  metrics.llmProxy.initializeLlmProxyMetrics();

  if (includeMcpMetrics) {
    metrics.mcp.initializeMcpMetrics(labelKeys);
  }

  if (includeAgentRunMetrics) {
    metrics.agentRun.initializeAgentRunMetrics(labelKeys);
  }

  metrics.database.initializeDatabaseMetrics();
  metrics.fileStorage.initializeFileStorageMetrics();
  metrics.rag.initializeRagMetrics();
  metrics.sandbox.initializeSandboxMetrics();
  metrics.scheduleTrigger.initializeScheduleTriggerMetrics();
  metrics.taskQueue.initializeTaskQueueMetrics();
  metrics.toolSearchText.initializeToolSearchTextMetrics();
  metrics.webhookTrigger.initializeWebhookTriggerMetrics();
  metrics.audit.initializeAuditMetrics({
    readExportBacklog: () => AuditLogModel.getExportBacklog(),
  });
  metrics.limit.initializeLimitMetrics();
  metrics.openappa.initializeOpenappaMetrics();
  metrics.chat.initializeChatMetrics();
  metrics.agentRuntime.initializeAgentRuntimeMetrics();
  agentRuntimeHealthMetrics.initialize();
  metrics.skill.initializeSkillMetrics();
  initializeActiveUsersMetrics();

  return labelKeys;
}

export { metrics };
export * as tracing from "./tracing";
