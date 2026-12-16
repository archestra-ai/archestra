---
title: Tracing
description: Send OpenTelemetry traces and logs for every LLM call, tool call, and agent run to your collector
order: 2
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Send model requests, tool calls, and backend logs to your OpenTelemetry collector.

## Configuration

1. Set [`ARCHESTRA_OTEL_EXPORTER_OTLP_ENDPOINT`](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_EXPORTER_OTLP_ENDPOINT) to the collector's **OTLP HTTP** base URL, usually port 4318:

   ```bash
   ARCHESTRA_OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318
   ```

2. If required, set [`ARCHESTRA_OTEL_EXPORTER_OTLP_AUTH_BEARER`](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_EXPORTER_OTLP_AUTH_BEARER), or both [`ARCHESTRA_OTEL_EXPORTER_OTLP_AUTH_USERNAME`](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_EXPORTER_OTLP_AUTH_USERNAME) and [`ARCHESTRA_OTEL_EXPORTER_OTLP_AUTH_PASSWORD`](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_EXPORTER_OTLP_AUTH_PASSWORD). Bearer authentication takes precedence.
3. Set [`ARCHESTRA_OTEL_TRACES_SAMPLE_RATE`](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_TRACES_SAMPLE_RATE) if you need to reduce ingest volume.
4. Restart the backend and send a chat message.
5. Search your tracing backend for service **Archestra** and a span named `chat <agent name>`.

Archestra appends `/v1/traces` and `/v1/logs` to the base URL.

### Collect Metrics Alongside Traces

Configure [Prometheus scraping](/docs/admin/observability/metrics#scraping) alongside traces. It includes [Guardrails and OpenAPPA hook and engine metrics](/docs/admin/observability/metrics/openappa) without additional setup.

### Logs

Archestra sends its backend logs to the same collector. Each record carries `trace_id` and `span_id`, plus `session_id` inside an agent session. Your tracing backend uses them to jump from a span to its logs.

## Content Capture

Archestra records message and tool content as span events:

| Span | Event | Content |
| --- | --- | --- |
| LLM | `gen_ai.content.prompt` | The request messages |
| LLM | `gen_ai.content.completion` | The response text |
| MCP | `gen_ai.content.input` | The tool arguments |
| MCP | `gen_ai.content.output` | The tool result |

Each event is truncated to 10,000 characters; [`ARCHESTRA_OTEL_CONTENT_MAX_LENGTH`](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_CONTENT_MAX_LENGTH) changes the limit.

Capture is on by default. Set [`ARCHESTRA_OTEL_CAPTURE_CONTENT=false`](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_CAPTURE_CONTENT) to leave the events out. With [content encryption](/docs/admin/content-encryption) on, capture is off by default. This keeps encrypted content from reaching your telemetry backend as plaintext. [`ARCHESTRA_OTEL_CAPTURE_CONTENT=true`](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_CAPTURE_CONTENT) turns it back on.

When content capture is disabled or a session suppresses content capture, LLM span error statuses also omit provider error messages.

## Verbose Tracing

By default, Archestra exports only agent spans: LLM calls, MCP tool calls, agent runs, and Knowledge Base calls. Set [`ARCHESTRA_OTEL_VERBOSE_TRACING=true`](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_VERBOSE_TRACING) to also export HTTP routes, outgoing HTTP calls, database queries, and DNS lookups. Use it for debugging. It multiplies span volume.

## Trace Structure

A session has one stable trace identity across turns and backend replicas. Each turn, inference request, tool call, and Guardrails hook is a separate span in its waterfall. The original session ID remains available as `gen_ai.conversation.id`; the trace ID is a stable 128-bit identifier derived from it. Calls without a session ID keep independent traces.

The root span's `route.category` tells you how the agent was invoked:

| Invocation | `route.category` |
| --- | --- |
| Chat UI | `chat` |
| [A2A](/docs/agents/triggers-and-channels/webhook-a2a) | `a2a` |
| Slack, Microsoft Teams, Telegram | `chatops` |
| Email | `email` |

Calls from your own applications to the [LLM Proxy](/docs/llm-proxy) (`route.category=llm-proxy`) and the [MCP Gateway](/docs/mcp/gateway) (`route.category=mcp-gateway`) join the trace for their recorded session identity.

To group LLM Proxy calls into one trace, send [`X-Archestra-Session-Id`](/docs/llm-proxy#custom-headers) with your conversation ID. Archestra records it as `gen_ai.conversation.id`. When Guardrails are active, [`X-Appa-Session-ID`](/docs/agents/guardrails/clients#session-headers) takes precedence as the recorded session identity. MCP Gateway spans use the Guardrails session identity when one is present.

## Continue a Caller's Trace

An application that calls an agent over [A2A](/docs/agents/triggers-and-channels/webhook-a2a) often traces its own work already. By default the agent's spans go to the session's trace, so the application's trace stops at the HTTP call and you match the two by hand. An OAuth client can ask for the agent's spans to be put in the application's own trace.

Turn it on per [OAuth client](/docs/mcp/authentication/applications): set `a2aTraceMode` to `caller` when you create or update the client through the API or the [`update_oauth_client`](/docs/reference/archestra-mcp-server#update_oauth_client) tool. The client needs the `a2a` scope. The default is `session`.

Then send a W3C `traceparent` header, and `tracestate` if you use one, with each A2A request:

```bash
curl -X POST "https://archestra.example.com/v2/a2a/<agentId>" \
  -H "Authorization: Bearer <oauth access token>" \
  -H "traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{"role":"ROLE_USER","parts":[{"text":"Audit every open PR."}]}}}'
```

The `chat <agent name>` span becomes a child of the span named in `traceparent`. The model calls, tool calls, Guardrails hooks and delegated agents of that run are its descendants, in the same trace. HTTP MCP servers the run calls receive a `traceparent` that names the `execute_tool` span, so their own spans join the trace too.

What the setting does not change:

- It applies to A2A requests authenticated with that client's tokens, on `/v1/a2a` and `/v2/a2a`. Other clients calling the same agent keep session grouping, and that client's own calls to the LLM Proxy or the MCP Gateway are traced as before. A personal token, a service account API key or an identity provider JWT cannot select it.
- A request with no `traceparent`, or one that is not valid W3C trace context, is grouped by session.
- Session, exporter, content capture and verbose tracing settings work the same in both modes. Sampling follows the usual parent rule: a `traceparent` flagged as sampled is recorded whatever [`ARCHESTRA_OTEL_TRACES_SAMPLE_RATE`](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_TRACES_SAMPLE_RATE) says, and one flagged as not sampled is not recorded.

Without the setting, a valid `traceparent` is not ignored: the agent span stays in the session's trace and carries a span link to the span it names, with `archestra.link.kind` set to `caller`. Background tasks keep the link too.

### IDs in a Continued Trace

The trace ID no longer comes from the session, so search by attribute:

| ID | Attribute | Relation to the trace |
| --- | --- | --- |
| `contextId` | `gen_ai.conversation.id` on every span, `archestra.a2a.context.id` on the agent span | The session. One conversation can span several traces: each turn is in the trace of the request that started it. |
| `taskId` | `archestra.a2a.task.id` on the agent span | One task is one agent span. A task that pauses for an approval and resumes has one agent span per run. |
| Run ID | `archestra.run.id` on the agent span | The same value as `taskId`. A send that returns a message without a task has neither. |
| Trace ID | | The trace ID from `traceparent`. Archestra does not generate one. |
| Span ID | | The agent span's parent is the span ID from `traceparent`. Every other span gets a new ID under its real parent. |

**Session Investigation** in Grafana looks a session up by the trace ID derived from its session ID. It does not show the spans of continued runs. Find them in your tracing backend by `gen_ai.conversation.id`.

### Background Tasks and Restarts

The run carries the mode and its parent, not the HTTP request. A task started with `returnImmediately` or `SendStreamingMessage` keeps adding spans to the caller's trace after the request has returned or the stream has dropped.

- A run starts at once, on the replica that received the request. It is not queued and never moves to another replica. If that replica stops, the task fails as it always has, and the spans already exported stay in the caller's trace.
- The task stores the trace context of the request that created it. A later request that feeds the same task, such as an approval answer, is traced under its own `traceparent`. If it has none, it continues the stored context, on whichever replica receives it.
- A new turn in the same `contextId` is a new task. It joins the trace of its own request, or the session's trace if that request has no valid `traceparent`.
- The client's setting is read on every send. After you switch it back to `session`, new sends and resumed tasks are grouped by session. Runs already in progress finish in the trace they started in.
- For an agent with a dedicated [Agent Runtime](/docs/agents/runtime), only the agent span joins the caller's trace. The model and tool calls made from inside its container are grouped by session.

## Investigate a Session

Open **Session Investigation** in Grafana and click a session row. **Session Trace** shows the session’s calls and policy checks. **Session Logs**, below it, shows inference, tool, Guardrails, and correlated application events. Select a session by its ID; the trace lookup happens automatically.

The session list includes first and last request times, agent, user, models, credential names, request count, token usage, elapsed time, total inference time, and estimated costs split by billed and subscription-covered usage. Totals come from persisted session summaries and include requests outside the dashboard's selected time range. The selected range determines which recent summaries appear. Both Loki and Tempo are required.

Summaries contain metadata only. Prompts, responses, credential values, and policy text are not included. New summaries and session traces appear as requests run after deployment; older telemetry is not rewritten.

## LLM Spans

LLM spans use `{operation} {model}`; Knowledge Base embeddings use `embedding {model}`. Use these attributes to filter requests and compare token use and cost.

| Attribute | Value |
| --- | --- |
| `gen_ai.operation.name` | `chat` or `generate_content` |
| `gen_ai.provider.name` | The provider, for example `openai` or `anthropic` |
| `gen_ai.request.model`, `gen_ai.response.model` | The requested model and the model that answered |
| `gen_ai.request.streaming` | `true` or `false` |
| `server.address` | The provider's base URL |
| `gen_ai.response.id`, `gen_ai.response.finish_reasons` | The provider's response ID and stop reasons, such as `["stop"]` or `["tool_calls"]` |
| `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.total_tokens` | Token counts. Input includes cached tokens. |
| `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_creation.input_tokens` | Prompt-cache reads and writes, part of the input tokens |
| `archestra.usage.cache_creation.1h_input_tokens` | Cache writes at the one-hour TTL (Anthropic and Bedrock) |
| `gen_ai.usage.reasoning.output_tokens` | Reasoning tokens, part of the output tokens (OpenAI and Gemini) |
| `archestra.cost` | Estimated cost in USD. Needs [model pricing](/docs/llm-proxy/cost-controls#model-pricing). |
| `archestra.billing.mode` | `metered` or `subscription` |
| `archestra.trigger.source` | Where the call came from, for example `api`, `chat`, `chatops:slack`, or `knowledge:embedding` |
| `archestra.auth.method` | How the request authenticated, for example `virtual_key` or `oauth_user` |
| `archestra.virtual_key.id`, `archestra.passthrough_virtual_key.id` | The [virtual key](/docs/llm-proxy/authentication) used, if any |
| `archestra.app.id`, `archestra.app.name` | The [app](/docs/chat/apps) that made the call, if any |
| `archestra.external_agent_id` | The [`X-Archestra-Agent-Id`](/docs/llm-proxy#custom-headers) header value |
| `archestra.run.id` | The [`X-Archestra-Run-Id`](/docs/llm-proxy#custom-headers) header value |
| `error.type` | The error class, when the call fails |

`gen_ai.usage.input_tokens` includes cached tokens. The `llm_tokens_total{type="input"}` metric does not. It reads lower when prompt caching is active.

Knowledge Base embedding and reranking calls have no agent attributes. Their `archestra.trigger.source` is `knowledge:embedding` or `knowledge:reranker`.

## MCP Tool Call Spans

Each tool call through the MCP Gateway is a span named `execute_tool {tool_name}`, for example `execute_tool github__list_repos`.

| Attribute | Value |
| --- | --- |
| `gen_ai.operation.name` | `execute_tool` |
| `gen_ai.tool.name` | The full tool name |
| `gen_ai.tool.call.id` | The tool call ID |
| `mcp.server.name` | The MCP server, for example `github` |
| `mcp.is_error_result` | `true` when the tool returned an error result |
| `mcp.blocked` | `true` when a [guardrail](/docs/agents/guardrails) blocked the call |
| `mcp.blocked_reason` | Why the call was blocked |
| `error.type` | The error class, when the call throws |

A blocked call never runs. Its span records the policy decision with span status `ERROR` and the reason as the status message.

## Identity Attributes

LLM spans, MCP spans, and agent run root spans carry who made the request:

| Attribute | Value |
| --- | --- |
| `gen_ai.agent.id`, `gen_ai.agent.name` | The Archestra agent. LLM Proxy calls report `LLM Proxy`. |
| `archestra.agent.type` | `agent`, `llm_proxy`, `mcp_gateway`, or `profile` |
| `archestra.agent.label.<key>` | Each agent label, for example `archestra.agent.label.environment=production` |
| `archestra.agent.team.ids`, `archestra.agent.team.names` | The agent's teams (arrays) |
| `archestra.agent.team.label.<key>` | The agent's team labels, merged per key across its teams (arrays) |
| `archestra.user.id`, `archestra.user.email`, `archestra.user.name` | The user who made the request, when known |
| `archestra.user.team.ids`, `archestra.user.team.names` | The user's teams (arrays) |
| `archestra.user.team.label.<key>` | The user's team labels, merged per key (arrays) |
| `gen_ai.conversation.id` | The session ID |

The LLM Proxy has no labels or teams. Filter its traffic by the `archestra.user.team.*`, `archestra.external_agent_id`, or `archestra.app.name` attributes.

## Proxy Request Log Events

Attribute logical [LLM Proxy](/docs/llm-proxy) and unified model API outcomes—including throttled, denied, cancelled, and midstream-failed requests—to a model, agent, user, app, or virtual key with the `archestra.llm_proxy.request` OpenTelemetry log event.

When an inference request handled by the shared proxy or unified model API finishes, logger `archestra-llm-proxy` emits one structured log record with body `"LLM proxy request completed"` (`INFO` on success or an incomplete terminal, `WARN` on failure) attached to the active trace context (`trace_id` and `span_id`). Like [`llm_proxy_request_duration_seconds`](/docs/admin/observability/metrics/llm#llm_proxy_request_duration_seconds), it records one event per logical request across internal retries and failovers. Model listing, unsupported passthrough endpoints, and provider file routes have no logical request event.

Authentication, authorization, and validation failures that reach Archestra but are rejected before the proxy handler emit `archestra.llm_proxy.rejected` with `WARN` severity. Search logger `archestra-llm-proxy` for that event name. Its attributes include `archestra.proxy.denial_kind` (`authentication`, `authorization`, or `validation`), `archestra.proxy.request_id`, `http.request.method`, `http.route`, `http.response.status_code`, and `client.address`. The application log carries the same fields and message `LLM proxy request rejected before handler`. These records contain no credentials, request body, query string, or path parameters. Credential failures detected inside the inference handler instead appear as `archestra.llm_proxy.request` with a 4xx `http.response.status_code`; search both event names for failed credentials. These events are not persisted audit events and do not appear in [`GET /api/audit-logs`](/docs/reference/api/operations#tag/audit-log/GET/api/audit-logs). Use ingress access logs for traffic rejected before it reaches Archestra.

Emission is best-effort and unsampled, so every completed proxy inference request emits `archestra.llm_proxy.request` regardless of [`ARCHESTRA_OTEL_TRACES_SAMPLE_RATE`](/docs/admin/deployment/configuration#ARCHESTRA_OTEL_TRACES_SAMPLE_RATE). The record uses a metadata-only allowlist—never prompts, completions, request or response bodies, headers, or error messages—and is not durable log replication. Use [LLM spans](#llm-spans) for token and cost attribution, [limit metrics](/docs/admin/observability/metrics/limits) for rule evaluations, and [audit logs](/docs/admin/observability/audit-logs) for administrative actions.

| Attribute | Value |
| --- | --- |
| `gen_ai.provider.name` | Provider name (for example `openai` or `anthropic`), or `router` if a unified-model request fails before provider selection |
| `gen_ai.operation.name` | Inference operation, such as `chat`, `generate_content`, or `embedding` |
| `gen_ai.request.streaming` | `true` or `false` |
| `http.response.status_code` | Committed HTTP status code (`200` when a stream fails after headers are sent, `499` on client disconnect before headers) |
| `archestra.proxy.outcome` | `success`, `incomplete`, `error`, `throttled`, `denied`, `cancelled`, `timeout`, or `overloaded` |
| `archestra.proxy.error_origin` | `none` for `success` or `incomplete`, `archestra`, `provider`, or `client` |
| `archestra.proxy.duration_seconds` | End-to-end logical request duration in seconds, including preflight and streaming |
| `error.type` | Normalized failure status code as a string (such as `"429"` or `"502"`), present on failed requests even when `http.response.status_code` is `200` |
| `gen_ai.request.model` | Requested model name, when resolved |
| `archestra.organization.id`, `gen_ai.agent.id`, `archestra.user.id` | Organization, agent, and user IDs, when available |
| `archestra.virtual_key.id`, `archestra.passthrough_virtual_key.id` | [Virtual key](/docs/llm-proxy/authentication) or passthrough virtual key ID, when used |
| `archestra.app.id` | [App](/docs/chat/apps) ID, when called from an app |
| `archestra.trigger.source` | Invocation source, such as `api`, `chat`, or `email`, when available |
| `archestra.model_pool.member_model`, `archestra.model_pool.id`, `archestra.provider_api_key.id`, `archestra.proxy.pool_attempts` | Configured final model-pool member model, pool ID, provider credential ID, and number of pool attempts, when a pool is used |
