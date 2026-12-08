import { SeverityNumber } from "@opentelemetry/api-logs";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import type { OTLPExporterNodeConfigBase } from "@opentelemetry/otlp-exporter-base";
import {
  defaultResource,
  detectResources,
  envDetector,
  hostDetector,
  type Resource,
  resourceFromAttributes,
} from "@opentelemetry/resources";
import type { ReadableLogRecord } from "@opentelemetry/sdk-logs";
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from "@opentelemetry/semantic-conventions";
import config from "@/config";
import type { AuditLog } from "@/types";

/**
 * Exports persisted audit metadata as OTLP logs, at least once.
 *
 * The audit_logs table is the outbox: a row written while export is active is
 * marked export_pending, and the audit_log_export task
 * (task-queue/handlers/audit-log-export-handler.ts) sends pending rows oldest
 * first, clearing the mark only after the destination accepts the batch. A
 * collector outage, a full destination or a backend restart delays delivery
 * instead of losing it; a crash between acceptance and the clear resends the
 * batch, so destinations deduplicate by `log.record.uid`.
 *
 * Records go to ARCHESTRA_AUDIT_LOG_OTEL_ENDPOINT when it is set, so a
 * security collector can receive them apart from general telemetry, and to the
 * backend's own OTLP log endpoint otherwise.
 */
class AuditLogExporter {
  private exporter: OTLPLogExporter | null = null;
  private exporterDestination: ExportDestination | null = null;
  private resource: Resource | null = null;

  /** Whether new audit rows should be queued for export. */
  isActive(): boolean {
    return config.auditLog.otelEnabled && getExportDestination() !== null;
  }

  /**
   * Sends one batch and resolves once the destination accepted it. Rejects
   * when the destination refused it or could not be reached; the OTLP
   * exporter has already retried transient failures by then.
   */
  async send(rows: AuditLog[]): Promise<void> {
    if (rows.length === 0) return;
    const exporter = this.getExporter();
    const resource = await this.getResource();
    const records = rows.map((row) => toLogRecord(row, resource));
    const result = await new Promise<{ code: number; error?: Error }>(
      (resolve) => exporter.export(records, resolve),
    );
    if (result.code !== EXPORT_RESULT_SUCCESS) {
      throw result.error ?? new Error("Audit log export failed");
    }
  }

  /** Closes the exporter; the next send opens a new one. */
  async shutdown(): Promise<void> {
    const exporter = this.exporter;
    this.exporter = null;
    this.exporterDestination = null;
    await exporter?.shutdown();
  }

  private getExporter(): OTLPLogExporter {
    const destination = getExportDestination();
    if (!destination) {
      throw new Error("Audit log export has no OTLP endpoint");
    }
    // Rebuilt when the destination changes (tests swap it at runtime).
    if (!this.exporter || this.exporterDestination !== destination) {
      void this.exporter?.shutdown();
      this.exporter = new OTLPLogExporter(destination);
      this.exporterDestination = destination;
    }
    return this.exporter;
  }

  private async getResource(): Promise<Resource> {
    if (!this.resource) {
      // Service identity plus the host (the pod) and OTEL_RESOURCE_ATTRIBUTES,
      // so the collector can tell deployments and replicas apart.
      const resource = defaultResource()
        .merge(detectResources({ detectors: [envDetector, hostDetector] }))
        .merge(
          resourceFromAttributes({
            [ATTR_SERVICE_NAME]: config.api.name,
            [ATTR_SERVICE_VERSION]: config.api.version,
          }),
        );
      await resource.waitForAsyncAttributes?.();
      this.resource = resource;
    }
    return this.resource;
  }
}

export const auditLogExporter = new AuditLogExporter();

// === Internal helpers ===

type ExportDestination = Partial<OTLPExporterNodeConfigBase>;

const AUDIT_SCOPE: ReadableLogRecord["instrumentationScope"] = {
  name: "archestra-audit",
};

/** `ExportResultCode.SUCCESS` from @opentelemetry/core. */
const EXPORT_RESULT_SUCCESS = 0;

/** The dedicated audit endpoint, else the backend's own OTLP log endpoint. */
function getExportDestination(): ExportDestination | null {
  if (config.auditLog.otelExporter) return config.auditLog.otelExporter;
  const otel = config.observability.otel;
  return otel.exportEnabled ? otel.logExporter : null;
}

function toLogRecord(row: AuditLog, resource: Resource): ReadableLogRecord {
  return {
    hrTime: toHrTime(row.occurredAt),
    hrTimeObserved: toHrTime(row.createdAt),
    eventName: `archestra.audit.${row.action}`,
    body: row.action,
    severityNumber: SeverityNumber.INFO,
    severityText: "INFO",
    resource,
    instrumentationScope: AUDIT_SCOPE,
    attributes: auditLogAttributes(row),
    droppedAttributesCount: 0,
  };
}

function toHrTime(date: Date): [number, number] {
  const ms = date.getTime();
  const seconds = Math.floor(ms / 1000);
  return [seconds, (ms - seconds * 1000) * 1_000_000];
}

/**
 * An explicit allowlist: snapshots and free text must never leak into export.
 * The actor's email and display name are the one exception, and only when the
 * operator opts in, so a SIEM can say who acted without a lookup by ID.
 */
function auditLogAttributes(row: AuditLog): Record<string, string | number> {
  const attributes: Record<string, string | number> = {
    "event.name": `archestra.audit.${row.action}`,
    "log.record.uid": row.id,
    // Product-specific audit fields have no matching OTel audit event schema.
    "archestra.audit.schema_version": 1,
    "archestra.audit.event_sequence": row.eventSequence,
    "archestra.organization.id": row.organizationId,
    "archestra.audit.action": row.action,
    "archestra.audit.outcome": row.outcome,
    "archestra.audit.actor_type": row.actorType,
  };
  const optional = {
    "archestra.audit.actor_id": row.actorId,
    "archestra.audit.impersonated_by": row.impersonatedBy,
    "archestra.audit.resource_type": row.resourceType,
    "archestra.audit.resource_id": row.resourceId,
    "archestra.audit.request_id": row.requestId,
    "http.request.method": row.httpMethod,
    "http.route": row.httpRoute,
    "http.response.status_code": row.httpStatus,
    "client.address": row.sourceIp,
    ...(config.auditLog.otelIncludeActorIdentity && {
      "archestra.audit.actor_email": row.actorEmail,
      "archestra.audit.actor_name": row.actorName,
    }),
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value !== null && value !== undefined) attributes[key] = value;
  }
  return attributes;
}
