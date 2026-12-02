---
title: MCP Gateway
description: One MCP endpoint that gives a client the tools, knowledge, subagents, and skills you choose
order: 2
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Connecting every coding agent or app directly to every MCP server spreads config files and credentials everywhere. An MCP Gateway puts one URL in front of your tools, knowledge, subagents, and skills. Archestra handles authentication behind that URL.

Everyone already gets a personal **My Gateway**. Create a shared gateway when a team, app, or script needs a fixed set of tools.

![The MCP Gateways page with personal and shared gateways](/docs/automated_screenshots/mcp-gateway_gateways.webp)

<span id="authentication"></span><span id="create-a-gateway"></span><span id="tool-assignment"></span><span id="resolve-at-call-time"></span><span id="load-tools-when-needed"></span><span id="subagents"></span><span id="choose-its-tools"></span>

## What a Gateway Exposes

Point Claude Code, Cursor, or your own app at a gateway to give it one consistent surface:

- **Tools:** Expose every tool the person can access (**All tools**) or only the tools you pick (**Manual**). By default, clients receive [`search_tools`](/docs/reference/archestra-mcp-server#search_tools) and [`run_tool`](/docs/reference/archestra-mcp-server#run_tool) instead of hundreds of tool definitions.
- **Subagents:** Expose any [subagent](/docs/agents/subagents) as an `agent__<name>` tool. With multiple dedicated runtime agents, [Agent Runtime Delegation](/docs/agents/subagents#agent-runtime-delegation) spreads runs across them with automatic retries and failover.
- **Knowledge:** Expose [knowledge bases](/docs/knowledge) through [`query_knowledge_sources`](/docs/reference/archestra-mcp-server#query_knowledge_sources) so clients answer from company documents with source links. Each person sees only the documents they can open.
- **Skills:** Publish organization [skills](/docs/agents/skills) as `skill://` resources to clients that support the MCP Skills extension.

<span id="knowledge"></span><span id="search-your-knowledge-from-any-client"></span><span id="publish-skills"></span><span id="custom-headers"></span><span id="elicitation"></span><span id="access-control"></span><span id="version-history"></span>

## Authentication

Archestra separates how clients reach the gateway from how the gateway reaches upstream servers:

- **Client to gateway:** Browser OAuth for coding agents, tokens or service-account keys for scripts, OAuth clients for apps, or your identity provider's JWT. See [MCP Gateway Authentication](/docs/mcp/authentication/gateway).
- **Gateway to MCP servers:** Each person's own account, a shared bot account, or their company identity. Server credentials never leave Archestra. See [MCP Server Credentials](/docs/mcp/authentication/servers).
