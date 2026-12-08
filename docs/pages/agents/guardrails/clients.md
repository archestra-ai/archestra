---
title: Guardrail Clients
sidebarTitle: Clients
description: Make Guardrails check your client, with built-in support or session headers
order: 3
beta: "Policy syntax and behavior may change as OpenAPPA evolves."
lastUpdated: 2026-11-03
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->

Guardrails check tool calls for clients routed through the [LLM Proxy](/docs/llm-proxy) and for Cursor through local hooks. Connect any natively supported client on [Connect](/docs/get-started/connect), or send session headers from your own app.

<a id="supported-clients"></a><a id="connect-a-client"></a>

## Natively Supported Clients

Clients with a shield badge on **Connect** support Guardrails natively:

![Connect page showing client cards with native Guardrails support](/docs/automated_screenshots/agents-guardrails-clients_supported-clients.webp)

- **Archestra Chat**
- **Claude Code**
- **Cursor**
- **Codex CLI**
- **OpenCode**
- **Kilo Code**

<a id="session-headers"></a><a id="unrecognized-clients"></a>

## Configure Other Clients

Custom apps, [SDKs](/docs/integrations/sdks-and-frameworks#session-ids-for-guardrails), and workflow tools such as [n8n](/docs/integrations/web-ui-and-automation#configure-guardrails) send session headers with every LLM Proxy request so Guardrails track restrictions across turns. To refuse clients that omit session headers, set **Other clients** to **Blocked** in **Settings → Guardrails**.

- **`X-Appa-Session-ID`:** Stable conversation or workflow run ID (reuse one UUID for the whole conversation).
- **`X-Appa-Parent-ID`:** Parent session ID for subagent or child workflow calls (omit otherwise).
- **`X-Archestra-Unattended`:** `1` when no person can answer approvals in the session, so the [Break the glass](/docs/agents/guardrails/policies#yells) settings can let a call that waits for human approval through (omit otherwise).

```bash
export SESSION_ID="$(uuidgen)"

curl "https://archestra.example.com/v1/openai/chat/completions" \
  -H "Authorization: Bearer $ARCHESTRA_VIRTUAL_KEY" \
  -H "X-Appa-Session-ID: $SESSION_ID" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"Hello"}]}'
```
