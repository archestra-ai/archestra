---
title: LLM Proxy
description: See and control every model call your company makes, from coding agents to your own apps
order: 4
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

The LLM Proxy sits between your clients and your model providers so every model call—from coding agents to production apps—passes through one control point. Clients keep their native API while Archestra adds:

- **[Guardrails](/docs/agents/guardrails):** Inspects every tool call and blocks actions that violate policy.
- **[Virtual keys](/docs/llm-proxy/authentication#standard-virtual-keys):** Keeps raw provider keys out of apps and lets you revoke access per app.
- **[Unified Model API](/docs/llm-proxy/unified-model):** Routes any provider through one endpoint, such as `anthropic:claude-sonnet-4-6` or `openai:gpt-5.4`.
- **[Model pools](/docs/llm-proxy/model-pools) and [auto routing](/docs/llm-proxy/auto-routing):** Fails over across keys automatically and sends simple sessions to cheaper models within a budget.
- **[Costs & Limits](/docs/llm-proxy/cost-controls) and [Logs](/docs/insights/logs):** Tracks per-person spend and enforces budgets, with flat-rate subscriptions recorded at $0 billed.

```mermaid
flowchart LR
    Clients["Claude Code · Cursor · Your apps"] --> Proxy["LLM Proxy"]
    Proxy --> Checks["Keys · Guardrails · Costs · Logs"]
    Checks --> Cloud["Cloud providers"]
    Checks --> Local["Self-hosted models"]
    class Proxy accent
    class Checks guard
```

<span id="authentication"></span><span id="openai-compatible-unified-model"></span><span id="supported-providers"></span>

## Start Using It

Add your cloud keys, subscriptions, or self-hosted servers (such as Ollama or vLLM) on **[Model Providers](/docs/llm-proxy/providers)**, then point your clients at Archestra:

![The LLM Proxy page, with the endpoint for each provider and the four ways to sign in](/docs/automated_screenshots/llm-proxy_proxy.webp)

- **Coding agents:** Connect through [Connect](/docs/get-started/connect) to configure the proxy automatically while keeping your subscription or key. [Cursor](/docs/agents/guardrails/clients#cursor) stays on its own models by default and enforces Guardrails through local hooks, or switches to your organization's provider keys when you enable the LLM Proxy.
- **Custom apps:** Point your provider SDK's base URL at the endpoint shown on **LLM Proxy** and authenticate with a [standard virtual key](/docs/llm-proxy/authentication#standard-virtual-keys).

<span id="custom-headers"></span><span id="usage"></span>

## Label Requests

Send optional headers to group requests by app, run, or session in logs and costs. Headers are labels only; create a named credential for verified [attribution in logs](/docs/llm-proxy/authentication#attribution-in-logs).

| Header | Groups requests by | Example |
| --- | --- | --- |
| `X-Archestra-Agent-Id` | Calling app | `workflow-service` |
| `X-Archestra-User-Id` | Archestra user ID | A member's user ID |
| `X-Archestra-Session-Id` | Session (shared with [MCP Gateway](/docs/mcp/gateway)) | `research-123` |
| `X-Archestra-Run-Id` | Run, for metrics | `run-456` |
| `X-Archestra-Meta` | All three (`<agent-id>/<run-id>/<session-id>`) | `workflow-service/run-456/research-123` |

Individual headers override values in `X-Archestra-Meta`, and segments cannot contain `/`. To enforce Guardrails on custom clients, send [`X-Appa-Session-ID`](/docs/agents/guardrails/clients#session-headers) with the same conversation ID.
