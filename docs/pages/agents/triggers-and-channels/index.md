---
title: Triggers & Channels
description: Start agent runs from webhooks, A2A calls, email, Slack, Microsoft Teams, Telegram, and Jira
order: 7
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Run your agents where your team already works. An agent can answer messages in Slack, Microsoft Teams, Telegram, and Jira issues. It can also reply to email, and run when another app or your own code calls it. It keeps the same tools, skills, and [Guardrails](/docs/agents/guardrails) everywhere.

| Where | How the Agent Is Chosen |
| --- | --- |
| [Slack](/docs/agents/triggers-and-channels/slack), [Microsoft Teams](/docs/agents/triggers-and-channels/ms-teams), [Telegram](/docs/agents/triggers-and-channels/telegram) | You assign an agent to each channel or direct message. |
| [Jira](/docs/agents/triggers-and-channels/jira) | Each Jira bot is pinned to one agent, with project bindings and project instructions. |
| [Incoming Email](/docs/agents/triggers-and-channels/email) | Each agent gets its own email address. |

## Start an Agent over HTTP

Software can start an agent too, not only people. There are two ways, depending on who makes the call: another app, or your own code.

| | [Webhook Triggers](/docs/agents/triggers-and-channels/webhook-triggers) | [A2A API](/docs/agents/triggers-and-channels/webhook-a2a) |
| --- | --- | --- |
| Use it when | Another app sends an event, such as a new alert | Your own code asks the agent something |
| The sender proves itself with | A signature | A token |
| The sender gets back | A confirmation that the event arrived | The agent's reply |
| The agent sees | Your instructions, plus the fields you pick | The whole message |

<span id="assigning-channels"></span>

## Add a Channel to an Agent

A channel is one place where people message the agent: a Slack or Microsoft Teams channel, a Telegram group, or a direct message. The agent you add it to answers the messages sent to the bot there.

![An agent's Messaging Channels tab with Slack, Teams, and Telegram channels and an email address](/docs/automated_screenshots/agents-triggers-and-channels_agent-channels.webp)

1. Connect the provider first. Each provider's page shows how.
2. Open the agent's **Messaging Channels** tab and click **Add channel**.
3. To change the channel's instructions or reply behavior, click **Settings** on it.

To see every channel at once, open the provider under messaging channel settings. Microsoft Teams and Telegram list each channel with its agent, whether it replies to all messages, and its settings. Personal chats stay hidden until you show them.

For Jira, [connect the bot and projects](/docs/agents/triggers-and-channels/jira#connect-jira) in messaging channel settings. Its agent stays pinned to that Jira identity.
