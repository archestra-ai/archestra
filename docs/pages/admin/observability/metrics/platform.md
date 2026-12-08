---
title: Platform Metrics
description: Look up HTTP, database pool, audit, storage, and process metrics.
order: 8
---

<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Track API latency, database connections, audit failures and export delivery, and stored-file cleanup.

## Metrics

| Metric | Labels | Measures |
| --- | --- | --- |
| <span id="http_request_duration_seconds"></span>`http_request_duration_seconds`, <span id="http_request_summary_seconds"></span>`http_request_summary_seconds` | `method`, `route`, `status_code` | API request duration, as a histogram and as a summary with quantiles |
| <span id="database_pool_connections"></span>`database_pool_connections` | `state` | Database pool connections: `total`, `idle`, and `waiting` |
| <span id="database_pool_size_limit"></span>`database_pool_size_limit` | | Maximum pool size per process |
| <span id="audit_write_failures_total"></span>`audit_write_failures_total` | `source`, `resource_type` | Audit log rows that failed to save |
| <span id="audit_export_events_total"></span>`audit_export_events_total` | | Audit events the [export](/docs/admin/observability/audit-logs) collector accepted |
| <span id="audit_export_failed_batches_total"></span>`audit_export_failed_batches_total` | | Audit export batches the collector refused or could not be reached for; their events stay queued |
| <span id="audit_export_pending_events"></span>`audit_export_pending_events` | | Audit events waiting for the collector to accept them. Read from the database, so aggregate replicas with `max()` |
| <span id="audit_export_oldest_pending_age_seconds"></span>`audit_export_oldest_pending_age_seconds` | | Age of the oldest audit event waiting for export, `0` when none is. Aggregate replicas with `max()` |
| <span id="file_storage_orphaned_objects_total"></span>`file_storage_orphaned_objects_total` | `provider`, `scope` | Stored files left behind by a failed delete |
| <span id="chat_message_feedback_total"></span>`chat_message_feedback_total` | `feedback` | Thumbs up, thumbs down, and cleared ratings on chat answers |
| `process_*`, `nodejs_*` | | Standard Node.js process metrics: CPU, memory, heap, event loop lag, and garbage collection |
