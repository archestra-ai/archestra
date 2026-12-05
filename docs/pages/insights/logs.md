---
title: Logs
description: Investigate model requests, tool calls, and admin changes
order: 1
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Know what every agent did, as whom, and what it cost. Archestra logs every model request, tool call, and admin change, from Chat, messaging channels, and connected clients. You do not turn anything on.

To forward **Audit** events to your SIEM, configure [audit log export](/docs/admin/observability/audit-logs).

![An incident investigation with model requests and parallel MCP tool calls on a shared waterfall timeline, including timing, tokens, cost, and conversation details](/docs/automated_screenshots/admin-logs_session-waterfall.webp)

## What Gets Logged

**Logs** has a tab for each type, newest first. Each tab has its own filters.

| Tab | One row per | Open a row for |
| --- | --- | --- |
| **LLM Proxy** | Session: agent, model, tokens, spend | The whole conversation. **Export JSON** saves it. |
| **MCP Gateway** | Tool call: tool, gateway, account used, result | The arguments and the full result |
| **Audit** | Change: who, what, when, and if it succeeded | The values before and after, the source IP, and any admin acting as someone else |
| **Guardrails** | Request to a service used by [Guardrails](/docs/agents/guardrails): service, tool, outcome. Or a [yell](/docs/agents/guardrails/policies#yells): the report, who sent it, and whether it is resolved | The service request and reply, or the whole report |

Open an **LLM Proxy** session to see every request and the MCP tool calls it triggered on one timeline; select a row for its timing, tokens, cost, conversation, and raw request and response. Requests handled by an [auto router](/docs/llm-proxy/auto-routing) are marked **auto→** and open to an **Auto routing** panel showing the router, tier scores, chosen model, and estimated savings. An **MCP Gateway** tool call shows where it sat in its session, or nearby calls from the same caller when it is not linked to one. Timing measures request processing before the log is saved, including the full stream for LLM requests. Older records may have no timing.

When your coding agent [hands a task to a Remote Agent](/docs/agents/runtime/handoff) and brings it back, the run's requests join the session's timeline. **Ran on** shows when the work was in your client and when it was in Agent Runtime. Click an Agent Runtime stretch to open the run.

If a model response stream ends cleanly before its provider reports token counts, the request still appears in the session with any response received so far. Its token count shows **Unknown** rather than zero; zero means the provider actually reported zero.

A session's **Status** shows **Failed** when a request failed or a Chat turn ended in an error, even if every request row looks healthy. The session page lists those errors under **Failed turns**, as the user saw them, and marks the last request before each one **Turn failed**. **Export JSON** includes them.

## Keep Prompts Out of the Logs

Keep the cost and audit trail without storing what people sent. Set [`ARCHESTRA_LOGS_CONTENT_MODE=metadata_only`](/docs/admin/deployment/configuration#ARCHESTRA_LOGS_CONTENT_MODE) and restart Archestra. Each row still shows the agent, the model or tool, the account used, tokens, cost, and whether the call failed. Opening it shows **Content not stored** instead of the prompt, response, arguments, or result.

- Rows already stored keep their content.
- Traces leave the content out too, even when content capture is on.
- Chat history is not affected.

## Keep Media in the Logs

By default, logs keep the conversation text but not the images, audio, and files in it. Each row shows **Not kept: media logging is off** where media was. To let Logs show and play media, go to **Settings → LLM**, turn on **Keep media in logs**, and click **Save**.

- The setting covers model requests and responses and MCP tool calls, from Chat, agents, and connected clients.
- Changing it needs [`organizationSettings:update`](/docs/reference/permissions#organizationSettings:update) and applies to new rows only.
- Traces never carry media, whatever the setting.

## Archive Old Logs

Archiving moves the prompts, responses and tool results of old logs to your own bucket. The rest of each row stays in the database, so Usage, cost limits and the Logs lists don't change. Opening an archived log loads its content back.

:::enterprise-only log archiving:::

1. Set [`ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS`](/docs/admin/deployment/configuration#ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS) (at least `35`) and restart.
2. In **Settings → LLM → Archive old logs**, pick a [blob provider](/docs/admin/blob-providers) and click **Save**. This needs [`organizationSettings:update`](/docs/reference/permissions#organizationSettings:update).

Nothing moves until both are set. Picking **Don't archive** stops it.

- Runs every 5 minutes. **Settings → LLM** shows the count archived and the last error.
- One gzipped JSON file per log, at `log-archive/llm/date=YYYY-MM-DD/<id>.json.gz` (`mcp/` for tool calls). Each file also holds the log's metadata, so BigQuery, Athena or Spark can query the bucket directly.
- The provider's identity must be able to read files, not just write them ([Grant Bucket Access](/docs/admin/blob-providers#grant-bucket-access)).
- Files are encrypted with [`ARCHESTRA_CONTENT_ENCRYPTION_SECRET`](/docs/admin/deployment/configuration#ARCHESTRA_CONTENT_ENCRYPTION_SECRET) when it's set. After a key rotation, keep the old key in `_PREVIOUS` to open logs archived before it.
- To delete archived content, add a lifecycle rule on `log-archive/`. A log whose file is gone still opens, without its content.
- Search doesn't match archived content.
- Logs archived to a provider stay there after you switch providers. Deleting that provider makes them unreadable.
- Encrypted chats and built-in Archestra MCP calls are never archived.

## Who Can Read Them

Each type has its own permission. Its `read` action shows your own records, and its `admin` action shows everyone's.

| Tab | Your own | Everyone's |
| --- | --- | --- |
| LLM Proxy, MCP Gateway | [`log:read`](/docs/reference/permissions#log:read) | [`log:admin`](/docs/reference/permissions#log:admin) |
| Guardrails | [`guardrailsLog:read`](/docs/reference/permissions#guardrailsLog:read) | [`guardrailsLog:admin`](/docs/reference/permissions#guardrailsLog:admin) |
| Audit | [`auditLog:read`](/docs/reference/permissions#auditLog:read) | [`auditLog:admin`](/docs/reference/permissions#auditLog:admin) |

Sharing an agent or a gateway with someone does not let them read its logs.

## Delete Old Logs

Logs stay forever by default. Set a [retention window](/docs/admin/deployment/configuration#data-retention) to delete them, or [archive them](#archive-old-logs) instead. Not both: the backend won't start with both set.

:::enterprise-only retention windows, which delete old logs automatically:::

Viewing and searching logs needs no license.

## What to Know

- Behind a load balancer, set [`ARCHESTRA_TRUST_PROXY`](/docs/admin/deployment/configuration#ARCHESTRA_TRUST_PROXY). Otherwise audit records show the load balancer's IP, not the client's.
- To send data to your own tools, use [metrics](/docs/admin/observability/metrics) and [traces](/docs/admin/observability/tracing).
