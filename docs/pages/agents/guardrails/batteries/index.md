---
title: Batteries
description: Cover an MCP server with ready-made Guardrails rules and live permission checks
order: 4
beta: "Policy syntax and behavior may change as OpenAPPA evolves."
enterprise: "Guardrails"
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

[Batteries](https://www.openappa.com/batteries) pack ready-made rules for MCP servers and provide [Guardrails](/docs/agents/guardrails) with permissions and context from the external systems your agents use via these MCP servers.

For example, a battery can check who can view a Google Drive folder and whether your agent is allowed to copy documents for internal use to that folder.

To start using a battery, attach it to an MCP server first. Ask the APPA Keeper agent or do it yourself in **Guardrails → Batteries**. Most batteries also need credentials to access external systems and the [code sandbox](/docs/admin/deployment/configuration#code-sandbox) with outbound access to those systems.

<span id="add-a-battery"></span><span id="setup-guides"></span>

## Built-In Batteries

Archestra ships with batteries included.

![The Batteries tab listing the batteries that ship with Archestra, with their status and servers](/docs/automated_screenshots/platform-openappa_batteries.webp)

- **[Google Workspace](/docs/agents/guardrails/batteries/google-workspace):** Drive, Docs, Sheets, and Slides
- **GitHub**
- **Linear**
- **Databricks**
- **Hugging Face**
- **Cloudflare:** read-only
- **Grain**
- **LaunchDarkly**
- **Microsoft Learn:** read-only
- **monday.com**
- **Notion**
- **PagerDuty**
- **PostHog**
- **Sentry**
- **xmemory**
- **Jev:** annotator model

## Enabled by Default in Every Starter Policy

- **Archestra:** checks built-in Archestra MCP tools.
- **Coding:** checks local coding agents' tools, such as shell, file, web tools, and others.
- **Claude Code:** specific adapter for the generic **Coding** battery.

<span id="write-your-own-battery"></span>

## Build a Custom Battery for Any MCP Server

1. Custom batteries require syncing your policies to a Git repository. Enable [Git sync](/docs/agents/guardrails/git-sync) under **Settings → Guardrails → Git sync**.
2. Ask an agent to build a battery for an MCP server using the [`appa-battery` skill](https://www.openappa.com/write-a-battery).
3. Merge the resulting pull request with your new battery under the `batteries/` folder and sync.
4. You can then find your new battery under **Guardrails → Batteries**. To start using it, attach it to an MCP server with the APPA Keeper agent or manually on the **Batteries** page.
