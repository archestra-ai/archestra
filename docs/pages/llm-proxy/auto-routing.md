---
title: Auto Routing
description: Route each AI session to a fast, normal, or smart model dynamically within a daily budget
order: 6
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

When a team starts using AI agents or chat at work, almost everyone points them at the most expensive frontier model. Nobody wants an agent to get stuck halfway through a hard task. In practice, a big chunk of the day goes to simple things like fixing a typo, summarizing a Slack thread, or answering a quick question. Paying frontier prices for all of that adds up fast.

Auto Routing is an [LLM Proxy](/docs/llm-proxy) feature that routes each session to a different model dynamically, invisibly to the AI agent or user. For example, it can send simpler tasks to a faster, cheaper model to save budget when a frontier model isn't needed, and keep your frontier model for the hard work.

You pick three models (**Fast**, **Normal**, and **Smart**) and a daily budget. Your agents and apps ask for `auto` (or a named router like `auto:support`). Archestra scores the first message, picks a model, and keeps the whole session on that model so prompt caches stay warm.

![Auto Routing routes simple, standard, and complex sessions to fast, normal, and smart models within a daily budget](/docs/auto-routing.svg)

If you want load balancing and failover across multiple keys for one model, use a [model pool](/docs/llm-proxy/model-pools) instead.

## Set It Up

You need [`llmProxy:update`](/docs/reference/permissions#llmProxy:update) to create or edit routers.

1. Add an organization-wide key for a decision model under [Model Providers](/docs/llm-proxy/providers): Jev (the default), OpenRouter, Azure Foundry, OpenAI, or Gemini. It scores the opening message of each new session. An Azure Foundry key can be [keyless](/docs/llm-proxy/providers/azure#sign-in-without-a-key): it scores with Archestra's Microsoft Entra ID identity.
2. Go to **LLM → Auto Routing** and click **Create auto router**.
3. Give it a name. Clients call `auto:` followed by that name (for example `auto:support`); leave it blank for `auto`.
4. Pick a provider key and model for **Fast**, **Normal**, and **Smart**. Each tier can use a different provider.
5. Pick a daily budget and turn auto routing on under **Settings → LLM**.

Open a router to see its current plan, expected daily spend, quality compared to sending everything to the smart model, and the split across tiers. Switch to **7 days** or **14 days** to see actual spend and estimated savings.

![An auto router's plan: expected spend against a Balanced budget, quality against the smart model, and the fast, normal, and smart split](/docs/automated_screenshots/llm-proxy-auto-routing_overview.webp)

## Call a Router

- **Agents and Chat:** pick a router in the agent form or chat model list (`auto` shows as **Auto**, `auto:support` as **Auto · support**). To route everything without a model of its own, set a router as the default under **Settings → Agents**.
- **Coding agents and apps:** grant the router under **Auto routers** on a [virtual key](/docs/llm-proxy/authentication#standard-virtual-keys) (a key can grant only auto routers, without adding provider keys) or an [OAuth client](/docs/llm-proxy/authentication#call-as-the-app). Point any OpenAI-compatible client (OpenCode, Codex, Open WebUI, or your own app) at `/v1/unified-model` with `"model": "auto"`.

```bash
curl "https://<archestra-host>/v1/unified-model/chat/completions" \
  -H "Authorization: Bearer $ARCHESTRA_VIRTUAL_KEY" \
  -H "Content-Type: application/json" \
  -H "X-Archestra-Session-Id: support-ticket-4821" \
  -d '{
    "model": "auto:support",
    "messages": [{"role": "user", "content": "Why did my invoice double this month?"}]
  }'
```

## Budget and Warm Start

The daily budget is an average daily target, not a hard cap. If you need a strict spending ceiling, add a [spend limit](/docs/llm-proxy/cost-controls/limits#create-a-limit) under **Limits**.

You can pick a preset (**Cost-efficient**, **Balanced**, **Intelligence**) or enter a **Custom** daily amount in USD. **Configure** previews the expected spend and tier split before you save.

![Configuring a router: a provider key and model per tier, the budget presets with the estimated split, and the decision model](/docs/automated_screenshots/llm-proxy-auto-routing_configure.webp)

New routers that use the default decision model can warm start from your organization's scored past proxy traffic (**Learn from past sessions** is on by default), so they don't have to wait for 200 live sessions before routing. While a router is still sized from past history, use **Expected traffic** (`1×` by default) next to the budget to scale that baseline up or down.

## Inspect Decisions and Savings

Open [Logs](/docs/insights/logs) under **Logs → LLM Proxy** to see why a session got its model and how much it saved. Auto-routed rows are marked **auto→**. Open a row to see the router name, scorer odds, chosen tier, and estimated savings compared to running on the smart model.
