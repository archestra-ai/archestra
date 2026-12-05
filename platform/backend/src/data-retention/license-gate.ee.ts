// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import config from "@/config";
import logger from "@/logging";
import { LOG_ARCHIVE_MIN_DAYS } from "@/types/log-archive.ee";

/**
 * Boot-time gate for the enterprise data-retention feature.
 *
 * Fails startup — rather than silently skipping deletion — when any retention
 * window is configured without an active enterprise license: an operator who
 * configured retention may be relying on it for a compliance requirement, so
 * "configured but not running" must be loud.
 *
 * Also warns when the interaction window is shorter than the longest
 * cost-limit window: default per-user limits aggregate the `interactions`
 * table over rolling/calendar-month periods, so deleting rows inside that
 * horizon can under-count usage against limits.
 */
export function assertRetentionConfigLicensed(): void {
  const { llmLogsDays, mcpLogsDays, chatConversationsDays } = config.retention;
  const auditLogDays = config.auditLog.retentionDays;
  const archiveDays = config.logArchive.afterDays;
  const anyConfigured =
    llmLogsDays > 0 ||
    mcpLogsDays > 0 ||
    chatConversationsDays > 0 ||
    auditLogDays > 0 ||
    archiveDays > 0;
  if (!anyConfigured) return;

  if (!config.enterpriseFeatures.core) {
    throw new Error(
      "Data retention (ARCHESTRA_LLM_LOGS_RETENTION_DAYS / " +
        "ARCHESTRA_MCP_LOGS_RETENTION_DAYS / " +
        "ARCHESTRA_CHAT_CONVERSATIONS_RETENTION_DAYS / " +
        "ARCHESTRA_AUDIT_LOG_RETENTION_DAYS / " +
        "ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS) requires an enterprise " +
        "license. Unset these variables or contact sales@archestra.ai.",
    );
  }

  assertLogArchiveWindow({ archiveDays, llmLogsDays, mcpLogsDays });

  if (llmLogsDays > 0 && llmLogsDays < 32) {
    logger.warn(
      { llmLogsDays },
      "ARCHESTRA_LLM_LOGS_RETENTION_DAYS is shorter than the longest " +
        "cost-limit window (a calendar month): default per-user token limits " +
        "may under-count usage. Consider a window of at least 32 days.",
    );
  }
}

// === internal ===

/**
 * The archive age must leave the content that live features still read in
 * Postgres. The archive and LLM/MCP log retention are two answers to the same
 * question, what happens to old logs: keep them in a bucket, or delete them.
 * Set together, one quietly undoes the other (retention deletes rows the
 * archive kept, or leaves their files behind in the bucket), so they are
 * refused together.
 */
function assertLogArchiveWindow(params: {
  archiveDays: number;
  llmLogsDays: number;
  mcpLogsDays: number;
}): void {
  const { archiveDays, llmLogsDays, mcpLogsDays } = params;
  if (archiveDays === 0) return;
  if (archiveDays < LOG_ARCHIVE_MIN_DAYS) {
    throw new Error(
      `ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS must be at least ${LOG_ARCHIVE_MIN_DAYS}: ` +
        "auto-routing learns from the opening prompts of the last 35 days of " +
        "sessions, which must still be in the database.",
    );
  }
  for (const [name, retentionDays] of [
    ["ARCHESTRA_LLM_LOGS_RETENTION_DAYS", llmLogsDays],
    ["ARCHESTRA_MCP_LOGS_RETENTION_DAYS", mcpLogsDays],
  ] as const) {
    if (retentionDays > 0) {
      throw new Error(
        `ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS and ${name} can't both be set: ` +
          "archive old logs to a bucket, or delete them, not both. To delete " +
          "archived logs after a while, add a lifecycle rule to the bucket.",
      );
    }
  }
}
