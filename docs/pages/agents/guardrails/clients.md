---
title: Guardrail Clients
sidebarTitle: Clients
description: Clients that support Guardrails natively and session headers for custom clients
order: 3
beta: "Policy syntax and behavior may change as OpenAPPA evolves."
enterprise: "Guardrails"
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Guardrails check tool calls for clients routed through the [LLM Proxy](/docs/llm-proxy) and for Cursor through local hooks. Connect any natively supported client on [Connect](/docs/get-started/connect), or send session headers from your own app.

<a id="supported-clients"></a><a id="connect-a-client"></a>

## Supported Clients

Clients with a shield badge on **Connect** support Guardrails natively:

![Connect page showing client cards with native Guardrails support](/docs/automated_screenshots/agents-guardrails-clients_supported-clients.webp)

- **Archestra Chat:** Built in to Archestra with full Guardrails support.
- **Claude Code:** Full Guardrails support through the LLM Proxy and [MCP Gateway](/docs/mcp/gateway).
- <span id="cursor"></span>**Cursor:** Checks local chats on your Cursor plan through local hooks (or through the LLM Proxy with your organization's keys); Cloud agents, re-enabled native web tools, and output sanitizers on Cursor's built-in tools run unchecked.
- **Codex CLI:** Code mode is refused because the proxy cannot inspect tool calls inside scripts.
- **ChatGPT:** Covers local Work and Codex tabs in the desktop app; web chats and dots run on OpenAI's servers without Guardrails.
- **Claude Desktop:** Covers the Code and Cowork tabs.
- **Copilot CLI:** Requires the OpenAI Responses API (OpenAI, Azure, GitHub Copilot, or xAI); fleet subagents, dynamic workflows, and one-shot (`-p`) approval prompts are unsupported.
- **OpenCode:** Set `"codemode": false` on the gateway entry so Guardrails inspect every tool call directly.
- **Kilo Code:** Same proxy coverage as OpenCode; editor webviews fall back to the native approval prompt instead of the compact CLI dialog.
- **Pi:** Full Guardrails support through the managed proxy and gateway connection.
- **Kimi Code:** Only new foreground subagents run under Guardrails; background, resumed, and swarm subagents are refused.
- **Grok Build:** Covers the managed CLI only (not Grok Bot desktop); native web/X search, workflows, monitors, scheduled runs, and nested subagents are unavailable.

<a id="session-headers"></a><a id="unrecognized-clients"></a>

## Configure Other Clients

Custom apps, [SDKs](/docs/integrations/sdks-and-frameworks#session-ids-for-guardrails), and workflow tools such as [n8n](/docs/integrations/web-ui-and-automation#configure-guardrails) send session headers with every LLM Proxy request so Guardrails track restrictions across turns. To refuse clients that omit session headers, set **Other clients** to **Blocked** in **Settings → Guardrails**.

- **`X-Appa-Session-ID`:** Stable conversation or workflow run ID (reuse one UUID for the whole conversation).
- **`X-Appa-Parent-ID`:** Parent session ID for subagent or child workflow calls (omit otherwise).
- **`X-Archestra-Unattended`:** Set to `1` when no person can answer approval prompts, allowing [Break the glass](/docs/agents/guardrails/policies#yells) rules to apply.

```bash
export SESSION_ID="$(uuidgen)"

curl "https://archestra.example.com/v1/openai/chat/completions" \
  -H "Authorization: Bearer $ARCHESTRA_VIRTUAL_KEY" \
  -H "X-Appa-Session-ID: $SESSION_ID" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"Hello"}]}'
```
