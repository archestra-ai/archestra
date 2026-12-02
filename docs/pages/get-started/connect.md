---
title: Connect Your Agents
description: Connect your AI client to Archestra's tools, models, and shared skills
order: 2
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Without a shared setup, every developer configures their own coding agent. One pastes a personal API key into Claude Code; another adds an unreviewed MCP server to Cursor. That creates data-leak risks, unapproved local tools, and unmanaged token spend.

**Connect** gives your team one self-serve page to connect their coding agents in a couple of minutes.

:::connect-animation:::

![Connect with Codex selected and its setup command](/docs/automated_screenshots/platform-connection_connect-with-ai.webp)

Connecting an agent sets up four things automatically:

- **Model routing:** Sends model traffic through the [LLM Proxy](/docs/llm-proxy) so logs, [Guardrails](/docs/agents/guardrails), and [cost controls](/docs/llm-proxy/cost-controls) apply. [Cursor](/docs/agents/guardrails/clients#cursor) keeps your Cursor plan by default and enforces Guardrails through local hooks unless you opt in to the LLM Proxy.
- **MCP servers:** Connects approved tools through the [MCP Gateway](/docs/mcp/gateway).
- **Shared skills:** Installs [skills](/docs/agents/skills) from your catalog.
- **System prompt:** Adds organization instructions to guide how agents run tools and skills.

Developers can disconnect an agent anytime from **Connect** to remove Archestra's hooks, gateway entries, and skills without touching their own setup. Admins can customize the Connect page under **Settings → Connect Page**.
