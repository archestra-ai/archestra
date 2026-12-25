import config from "@/config";
import logger from "@/logging";
import { AuditLogModel } from "@/models";
import { auditLogExporter } from "@/observability/audit-log-export";

export async function handleAuditLogCleanup(): Promise<void> {
  const { retentionDays } = config.auditLog;

  if (retentionDays === 0) {
    logger.debug(
      { retentionDays },
      "audit-log retention sweep: disabled (retentionDays=0)",
    );
    return;
  }

  const before = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);

  try {
    // While export is active, rows the destination has not accepted yet stay
    // past retention until they are delivered. With export turned off, they
    // are deleted like any other row; say so, since they never reached it.
    const exportActive = auditLogExporter.isActive();
    const undelivered = await AuditLogModel.countExportPendingOlderThan(before);
    if (undelivered > 0) {
      logger.warn(
        { undelivered, retentionDays, exportActive },
        exportActive
          ? "audit-log retention sweep: keeping rows past retention until the export destination accepts them"
          : "audit-log retention sweep: deleting rows that were queued for export but never delivered (export is off)",
      );
    }
    // Single DELETE across all orgs — the index on `created_at` makes this
    // cheap, and one query is much friendlier than N round-trips per org.
    const deleted = await AuditLogModel.deleteAllOlderThan(before, {
      keepExportPending: exportActive,
    });
    logger.info(
      { deleted, retentionDays, before: before.toISOString() },
      "audit-log retention sweep: complete",
    );
  } catch (error) {
    logger.error(
      {
        error: error instanceof Error ? error.message : String(error),
        retentionDays,
      },
      "audit-log retention sweep: failed",
    );
  }
}
