/**
 * Prometheus metrics for the audit log write and export paths.
 *
 * Audit rows are written best-effort (fire-and-forget on the HTTP hook, and
 * `void`-dispatched on the auth surface), so a failed insert is otherwise only
 * a log line. This counter makes that loss alertable.
 *
 * Failed writes in the last 5m, by source:
 * sum by (source) (rate(audit_write_failures_total[5m]))
 *
 * Export is separate from the write: a persisted row is queued and sent by the
 * audit_log_export task. The backlog gauges read the shared database, so every
 * replica reports the same value; aggregate them with max(), not sum().
 *
 * Delivery lag: max(audit_export_oldest_pending_age_seconds)
 */

import client from "prom-client";
import logger from "@/logging";

type AuditExportBacklog = { pending: number; oldestCreatedAt: Date | null };

let auditWriteFailuresTotal: client.Counter<string>;
let auditExportedEventsTotal: client.Counter<string>;
let auditExportFailedBatchesTotal: client.Counter<string>;

let initialized = false;

/**
 * `readExportBacklog` is AuditLogModel.getExportBacklog, passed in because
 * this module sits below the models layer.
 */
export function initializeAuditMetrics(params: {
  readExportBacklog: () => Promise<AuditExportBacklog>;
}): void {
  if (initialized) return;
  initialized = true;

  auditWriteFailuresTotal = new client.Counter({
    name: "audit_write_failures_total",
    help: "Total audit log rows that failed to persist, by source and resource type",
    labelNames: ["source", "resource_type"],
  });

  auditExportedEventsTotal = new client.Counter({
    name: "audit_export_events_total",
    help: "Audit events the OTLP export destination accepted",
  });

  auditExportFailedBatchesTotal = new client.Counter({
    name: "audit_export_failed_batches_total",
    help: "Audit export batches the OTLP destination refused or could not be reached for; the events stay queued",
  });

  // One backlog read serves both gauges within a scrape.
  let backlog: Promise<AuditExportBacklog> | null = null;
  const readBacklog = () => {
    backlog ??= params.readExportBacklog().finally(() => {
      backlog = null;
    });
    return backlog;
  };

  new client.Gauge({
    name: "audit_export_pending_events",
    help: "Persisted audit events not yet accepted by the OTLP export destination. Aggregate across replicas with max(), not sum().",
    async collect() {
      try {
        this.set((await readBacklog()).pending);
      } catch (error) {
        logger.warn({ err: error }, "Could not read the audit export backlog");
      }
    },
  });

  new client.Gauge({
    name: "audit_export_oldest_pending_age_seconds",
    help: "Age of the oldest audit event not yet accepted by the OTLP export destination, 0 when none is pending. Aggregate across replicas with max(), not sum().",
    async collect() {
      try {
        const { oldestCreatedAt } = await readBacklog();
        this.set(
          oldestCreatedAt
            ? Math.max(0, (Date.now() - oldestCreatedAt.getTime()) / 1000)
            : 0,
        );
      } catch (error) {
        logger.warn({ err: error }, "Could not read the audit export backlog");
      }
    },
  });

  logger.debug("Audit metrics initialized");
}

export function reportAuditWriteFailure(params: {
  source: "http" | "auth" | "mcp_tool";
  resourceType: string | null;
}): void {
  if (!auditWriteFailuresTotal) return;
  auditWriteFailuresTotal.inc({
    source: params.source,
    resource_type: params.resourceType ?? "unknown",
  });
}

export function reportAuditExportedEvents(count: number): void {
  auditExportedEventsTotal?.inc(count);
}

export function reportAuditExportFailedBatch(): void {
  auditExportFailedBatchesTotal?.inc();
}
