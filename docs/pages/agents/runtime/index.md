---
title: Agent Runtime
description: Run coding agents and long tasks in their own Kubernetes containers
order: 2
beta: "Agent Runtime is in Beta and requires the [Agent Sandbox controller](/docs/agents/runtime/setup#cluster-prerequisites)."
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Coding agents like Claude Code, Codex, and OpenCode work great on a laptop, until a task takes twenty minutes, needs to keep running after you close the lid, or needs to be triggered from Slack, email, or CI. Running them in a vendor's hosted cloud means handing your code and credentials to someone else's infrastructure.

Agent Runtime runs those same coding agents inside your own Kubernetes cluster. Each task gets its own container, a live terminal you can watch, and files that persist across follow-ups. Model calls still flow through the [LLM Proxy](/docs/llm-proxy) and tool calls through the [MCP Gateway](/docs/mcp/gateway), so your logs, [Guardrails](/docs/agents/guardrails), and cost limits apply automatically. Needs the [Agent Sandbox controller](/docs/agents/runtime/setup#cluster-prerequisites) - see [Setup](/docs/agents/runtime/setup).

![The Create Agent page showing Archestra, Claude Code, Codex, OpenCode, Hermes, OpenClaw, Grok Build, Kimi Code, GitHub Copilot CLI, and Custom image](/docs/automated_screenshots/agents-runtime_create-agent.webp)

## Give an Agent Work from Anywhere

Once an agent has a dedicated runtime, you can send it tasks from Archestra chat, [Slack](/docs/agents/triggers-and-channels/slack), [Microsoft Teams](/docs/agents/triggers-and-channels/ms-teams), [Telegram](/docs/agents/triggers-and-channels/telegram), [Email](/docs/agents/triggers-and-channels/email), a [subagent](/docs/agents/subagents) coordinator, [A2A](/docs/agents/triggers-and-channels/webhook-a2a), or CI scripts. You can also [hand a session off](/docs/agents/runtime/handoff) from a coding agent on your laptop and pull the result back as a patch when it finishes.

Runs keep working after you close the tab. Idle runs pause while keeping their files, so follow-ups resume the same workspace until the run reaches its maximum duration.

## Choose the Account a Run Uses

When a team shares a coding agent, people rarely want the same billing setup. One engineer already pays for Claude Max or ChatGPT Pro and would rather use their own subscription than burn company API budget. Another has no personal plan and needs a company API key. Meanwhile, for some runtimes, an organization wants every agent pinned to one specific company key and model, with no personal plans allowed.

Archestra resolves who pays in three layers: **runtime → agent → person**. Whatever a higher layer locks stays locked below it; anything it leaves open passes down to the next layer.

- **Runtime:** in **Settings → Agents → Runtimes** (needs [`organizationSettings:update`](/docs/reference/permissions#organizationSettings:update)), lock a runtime to personal subscriptions or a provider API key, and optionally pin a shared key and model. The rule takes effect immediately for every agent on that runtime without erasing their own settings - remove the rule later and every agent returns to what it had before.
- **Agent:** when the runtime leaves the choice open, whoever configures an agent decides whether it allows personal subscriptions, a provider API key, or both, and can optionally fix the key and model.
- **Person:** when an agent allows both, each person switches their own runs between their personal subscription and the company API key right on the agent's page, without changing the agent for anyone else.

Personal subscriptions work on **Claude Code** (Claude Pro/Max, plus [custom Claude Code images](/docs/agents/runtime/custom-images#run-on-personal-claude-subscriptions)), **Codex** (ChatGPT), **Grok Build** (SuperGrok), and **GitHub Copilot CLI** (Copilot, alongside enterprise plans). Every other runtime runs on a provider API key configured in Archestra. Containers only ever receive a short-lived virtual key - real provider keys and personal tokens stay in Archestra.

## Limits, Network Access, and Guardrails

- **Limits and compute tiers:** cap idle time, maximum duration, metered spend, and container size per runtime or per agent, with optional scale-up to a larger [runtime tier](/docs/agents/runtime/setup#runtime-tiers).
- **Network access:** runs can reach the public internet by default. Restrict outbound access per [environment](/docs/admin/environments#network-egress-policies) or per agent.
- **Guardrails:** [Guardrails](/docs/agents/guardrails) check every model and tool call inside the container. Calls needing human approval wait in the run's live terminal unless your policy waives unattended reviews.
- **Custom toolchains and images:** built-in images include Node.js, Python, Rust, and PostgreSQL with pgvector. To add another compiler or run your own agent container, see [Custom Images](/docs/agents/runtime/custom-images).
