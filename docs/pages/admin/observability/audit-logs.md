---
title: Audit log export
description: Send administrative audit events to your SIEM through an OpenTelemetry Collector
order: 3
---

<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Send key changes, permission updates, and other recorded administrative actions to your security monitoring stack. Archestra exports metadata from the same persisted events available through its audit API as OpenTelemetry logs. To inspect these events in Archestra's **Logs** under the **Audit** type, see [Logs](/docs/insights/logs).

Invalid LLM Proxy credentials and malformed proxy requests are recorded in [proxy request log events](/docs/admin/observability/tracing#proxy-request-log-events). Search both `archestra.llm_proxy.request` for credentials rejected inside an inference handler and `archestra.llm_proxy.rejected` for requests rejected before the handler. They are not administrative audit events and do not appear among Audit events or in the audit API. For requests blocked before reaching Archestra, use ingress access logs.

## Connect Your Collector

Use a collector that accepts OTLP over HTTP and forwards logs to your destination.

1. Set these environment variables on the backend:
   ```bash
   ARCHESTRA_AUDIT_LOG_OTEL_ENABLED=true
   ARCHESTRA_OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318
   ```
   [`ARCHESTRA_AUDIT_LOG_OTEL_ENABLED`](/docs/admin/deployment/configuration#ARCHESTRA_AUDIT_LOG_OTEL_ENABLED) enables audit export. The [OTLP endpoint](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_EXPORTER_OTLP_ENDPOINT) is shared with backend logs and traces; audit records go to `/v1/logs`. To send audit records to a collector of their own, set [`ARCHESTRA_AUDIT_LOG_OTEL_ENDPOINT`](/docs/admin/deployment/configuration#ARCHESTRA_AUDIT_LOG_OTEL_ENDPOINT) instead.
2. For authentication, set the [bearer token](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_EXPORTER_OTLP_AUTH_BEARER), or the [username](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_EXPORTER_OTLP_AUTH_USERNAME) and [password](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_EXPORTER_OTLP_AUTH_PASSWORD). A dedicated audit endpoint takes its own [bearer token](/docs/admin/deployment/configuration#ARCHESTRA_AUDIT_LOG_OTEL_AUTH_BEARER) or [username](/docs/admin/deployment/configuration#ARCHESTRA_AUDIT_LOG_OTEL_AUTH_USERNAME) and [password](/docs/admin/deployment/configuration#ARCHESTRA_AUDIT_LOG_OTEL_AUTH_PASSWORD). Use HTTPS for a remote collector.
3. Enable a logs pipeline in your collector, configure its destination, and restart the backend.

For example, this diagnostic collector configuration prints incoming log records:

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
exporters:
  debug:
    verbosity: detailed
service:
  pipelines:
    logs:
      receivers: [otlp]
      exporters: [debug]
```

Create a test agent, then search the collector output for instrumentation scope `archestra-audit` and event name `archestra.audit.agent.created`. Its `log.record.uid` matches the event ID returned by [`GET /api/audit-logs`](/docs/reference/api/operations#tag/audit-log/GET/api/audit-logs). On the shared endpoint, backend logs arrive too; filter by the audit scope to separate them.

## Route Events to Your SIEM

Your collector connects Archestra's OTLP logs to the destination your security team uses.

- Splunk: use the Collector's [Splunk HEC exporter](https://help.splunk.com/en?resourceId=gdi_opentelemetry_components_splunk-hec-exporter) and select a Platform index and sourcetype.
- Microsoft Sentinel: configure the target workspace, authentication and ingestion rules using [Azure Monitor OTLP ingestion](https://learn.microsoft.com/en-us/azure/azure-monitor/containers/opentelemetry-protocol-ingestion), or transform records for its Logs Ingestion API.
- Elastic Security: configure an ingestion endpoint and [map the event fields to ECS](https://www.elastic.co/docs/solutions/security/get-started/elastic-security-requirements).

Receiving OTLP does not configure security detections. Verify that a test event is searchable in the intended index or table and that your rules read its mapped fields.

## Event Content and Delivery

Audit records identify the action and its outcome; the attribute table below lists the exported fields. All records have INFO severity, including denied and failed actions: write security rules against `archestra.audit.outcome`.

- Snapshots, names, emails, raw request URLs, user agents, prompts and responses are excluded. Actor and resource IDs and IP addresses can still identify people; restrict destination access and retention. Some events, including service-account events, have no actor ID.
- To name who acted, set [`ARCHESTRA_AUDIT_LOG_OTEL_INCLUDE_ACTOR_IDENTITY`](/docs/admin/deployment/configuration#ARCHESTRA_AUDIT_LOG_OTEL_INCLUDE_ACTOR_IDENTITY). Records then carry the actor's email and display name, never the resource's name or other free text.
- Export runs independently of application log levels and trace sampling, and records carry no trace context. Audit export does not add LLM request or MCP tool-call payloads.

Delivery is at least once:

- Each event is saved before it is sent. A background task sends saved events, oldest first, about every 15 seconds, and marks them delivered only once the collector accepts them.
- A collector outage, a refused batch or a backend restart delays events instead of losing them. They are sent once the collector accepts them again.
- An event can arrive twice if the backend stops between the collector accepting it and marking it delivered. Deduplicate by deployment and `log.record.uid`. To tell deployments apart, set `OTEL_RESOURCE_ATTRIBUTES`, for example `deployment.environment.name=production`; records carry it as resource attributes.
- Only events recorded while export is enabled and has an endpoint are sent. Enabling export does not replay earlier events; [retrieve those through the API](#retrieve-events-through-the-api). Export does not guarantee that every action produced an audit row: watch [`audit_write_failures_total`](/docs/admin/observability/metrics/platform#audit_write_failures_total) for that.
- With [audit retention](/docs/admin/deployment/configuration#ARCHESTRA_AUDIT_LOG_RETENTION_DAYS), undelivered events stay past retention until the collector accepts them. If you turn export off, they are deleted with other expired events and the backend logs a warning.
- To alert on delivery, use [`audit_export_oldest_pending_age_seconds`](/docs/admin/observability/metrics/platform#audit_export_oldest_pending_age_seconds) and [`audit_export_failed_batches_total`](/docs/admin/observability/metrics/platform#audit_export_failed_batches_total).

Collector transforms can use these attribute keys:

| Information | Attribute |
| --- | --- |
| Event identity | `log.record.uid`, `archestra.audit.event_sequence` |
| Schema and organization | `archestra.audit.schema_version`, `archestra.organization.id` |
| Action and outcome | `archestra.audit.action`, `archestra.audit.outcome` |
| Actor | `archestra.audit.actor_type`, `archestra.audit.actor_id`, `archestra.audit.impersonated_by`, and with actor identity on, `archestra.audit.actor_email`, `archestra.audit.actor_name` |
| Resource | `archestra.audit.resource_type`, `archestra.audit.resource_id` |
| Request | `archestra.audit.request_id`, `http.request.method`, `http.route`, `http.response.status_code`, `client.address` |

Missing values are omitted. Behind a trusted reverse proxy, configure [`ARCHESTRA_TRUST_PROXY`](/docs/admin/deployment/configuration#ARCHESTRA_TRUST_PROXY) to preserve the client IP.

## Retrieve Events Through the API

Use [`GET /api/audit-logs`](/docs/reference/api/operations#tag/audit-log/GET/api/audit-logs) to retrieve persisted events, including historical records that have not been removed by [audit retention](/docs/admin/deployment/configuration#ARCHESTRA_AUDIT_LOG_RETENTION_DAYS).

Authenticate with a dedicated [service account](/docs/reference/api#service-accounts) whose role has [`auditLog:read`](/docs/reference/permissions#auditLog:read) and [`auditLog:admin`](/docs/reference/permissions#auditLog:admin) for organization-wide collection. Pass `pagination.nextCursor` as the next request's `cursor` until `pagination.hasNext` is false. Pages are newest first; use `limit=100` for 100 events per page (the default is 20).

Use the API for events recorded before export was enabled. A scheduled collector needs persistent checkpoints, overlapping date windows, retries and deduplication by deployment and event ID. API responses can contain more sensitive fields than the OTLP export, including snapshots; apply your own allowlist before forwarding them.
