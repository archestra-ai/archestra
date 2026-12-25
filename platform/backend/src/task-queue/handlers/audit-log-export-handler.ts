import logger from "@/logging";
import AuditLogModel from "@/models/audit-log";
import { auditLogExporter } from "@/observability/audit-log-export";
import {
  reportAuditExportedEvents,
  reportAuditExportFailedBatch,
} from "@/observability/metrics/audit";
import type { TaskHandlerContext } from "@/types";

/** Audit rows sent per OTLP request. */
const AUDIT_EXPORT_BATCH_SIZE = 500;
/** How long one run keeps sending batches before it yields to the next tick. */
const AUDIT_EXPORT_TIME_PER_RUN_MS = 60 * 1000;

/**
 * Sends audit rows queued for OTLP export, oldest first, and clears each
 * batch's mark only after the destination accepted it. A failed batch stays
 * queued and the run stops, so the next tick retries it in order; nothing is
 * skipped. A fast no-op while export is off and nothing is queued.
 */
export async function handleAuditLogExport(
  _payload?: Record<string, unknown>,
  context?: Pick<TaskHandlerContext, "shutdownSignal">,
  params?: { batchSize?: number },
): Promise<void> {
  if (!auditLogExporter.isActive()) return;
  const batchSize = params?.batchSize ?? AUDIT_EXPORT_BATCH_SIZE;
  const deadline = Date.now() + AUDIT_EXPORT_TIME_PER_RUN_MS;
  while (Date.now() < deadline && !context?.shutdownSignal?.aborted) {
    const rows = await AuditLogModel.findExportPending(batchSize);
    if (rows.length === 0) return;
    try {
      await auditLogExporter.send(rows);
    } catch (error) {
      reportAuditExportFailedBatch();
      logger.warn(
        { err: error, batchSize: rows.length },
        "Audit log export failed; the batch stays queued for the next run",
      );
      return;
    }
    await AuditLogModel.markExported(rows.map((row) => row.id));
    reportAuditExportedEvents(rows.length);
    if (rows.length < batchSize) return;
  }
}
