---
title: Audit log export
description: Send administrative audit events to your SIEM through an OpenTelemetry Collector
order: 3
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Archestra records administrative actions as audit events: sign-ins, permission changes, API key and OAuth client changes, impersonation. You can browse them in [Logs](/docs/insights/logs) under the **Audit** type. To get them into your SIEM, Archestra sends each event as an OpenTelemetry log to a collector you run.

Rejected LLM Proxy credentials are not audit events; find them in [proxy request log events](/docs/admin/observability/tracing#proxy-request-log-events).

## Connect Your Collector

1. Set these on the backend:
   ```bash
   ARCHESTRA_AUDIT_LOG_OTEL_ENABLED=true
   ARCHESTRA_AUDIT_LOG_OTEL_ENDPOINT=http://audit-collector:4318
   ```
   Leave out [`ARCHESTRA_AUDIT_LOG_OTEL_ENDPOINT`](/docs/admin/deployment/configuration#ARCHESTRA_AUDIT_LOG_OTEL_ENDPOINT) to use the [shared OTLP endpoint](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_EXPORTER_OTLP_ENDPOINT) instead, alongside backend logs and traces. For credentials, see the [audit endpoint settings](/docs/admin/deployment/configuration#ARCHESTRA_AUDIT_LOG_OTEL_AUTH_BEARER). Use HTTPS for a remote collector.
2. In the collector, add a logs pipeline to your SIEM: Splunk through the [HEC exporter](https://help.splunk.com/en?resourceId=gdi_opentelemetry_components_splunk-hec-exporter), Microsoft Sentinel through [Azure Monitor OTLP ingestion](https://learn.microsoft.com/en-us/azure/azure-monitor/containers/opentelemetry-protocol-ingestion), or Elastic with [fields mapped to ECS](https://www.elastic.co/docs/solutions/security/get-started/elastic-security-requirements).
3. Restart the backend, create a test agent, and look in your SIEM for the event `archestra.audit.agent.created` from the instrumentation scope `archestra-audit`.

## Delivery

- Every event reaches the collector at least once. Archestra saves each event first and sends it within about 15 seconds. A collector outage or a backend restart delays events; it does not lose them.
- An event can occasionally arrive twice, so deduplicate on `log.record.uid`. If several deployments send to one SIEM, tell them apart with `OTEL_RESOURCE_ATTRIBUTES`, for example `deployment.environment.name=production`.
- Only events recorded while export is on are sent. For earlier ones, use the [API](#retrieve-events-through-the-api).
- With [audit retention](/docs/admin/deployment/configuration#ARCHESTRA_AUDIT_LOG_RETENTION_DAYS) set, events the collector has not accepted yet are kept until it does.
- To alert when delivery falls behind, watch [`audit_export_oldest_pending_age_seconds`](/docs/admin/observability/metrics/platform#audit_export_oldest_pending_age_seconds).

## What an Event Contains

Events carry IDs and request metadata, never snapshots, prompts, resource names, URLs or user agents. Every event has INFO severity, including denied and failed actions, so write rules against `archestra.audit.outcome`.

| Information | Attribute |
| --- | --- |
| Event | `log.record.uid`, `archestra.audit.event_sequence`, `archestra.audit.schema_version`, `archestra.organization.id` |
| Action | `archestra.audit.action`, `archestra.audit.outcome` |
| Actor | `archestra.audit.actor_type`, `archestra.audit.actor_id`, `archestra.audit.impersonated_by` |
| Resource | `archestra.audit.resource_type`, `archestra.audit.resource_id` |
| Request | `archestra.audit.request_id`, `http.request.method`, `http.route`, `http.response.status_code`, `client.address` |

- Missing values are left out. Service-account events, for example, have no actor ID.
- To name who acted, set [`ARCHESTRA_AUDIT_LOG_OTEL_INCLUDE_ACTOR_IDENTITY`](/docs/admin/deployment/configuration#ARCHESTRA_AUDIT_LOG_OTEL_INCLUDE_ACTOR_IDENTITY). Events then also carry `archestra.audit.actor_email` and `archestra.audit.actor_name`.
- IDs and IP addresses can still identify people, so restrict who can read the events in your SIEM.
- Behind a reverse proxy, set [`ARCHESTRA_TRUST_PROXY`](/docs/admin/deployment/configuration#ARCHESTRA_TRUST_PROXY) so `client.address` is the client's IP, not the proxy's.

## Retrieve Events Through the API

[`GET /api/audit-logs`](/docs/reference/api/operations#tag/audit-log/GET/api/audit-logs) returns every stored event, including those from before export was turned on. Call it with a [service account](/docs/reference/api#service-accounts) whose role has [`auditLog:read`](/docs/reference/permissions#auditLog:read) and [`auditLog:admin`](/docs/reference/permissions#auditLog:admin). Results come newest first; pass `pagination.nextCursor` as the next `cursor` until `pagination.hasNext` is false.

The API also returns before-and-after snapshots, which the export leaves out. Filter them out before you forward API results to a SIEM.
