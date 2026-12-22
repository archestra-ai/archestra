---
title: Claude Desktop
description: Route Claude Desktop's inference and tools through Archestra
order: 2
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

A small setup helper connects Claude Desktop to Archestra. It routes Desktop's model requests through the [LLM Proxy](/docs/llm-proxy), connects your MCP Gateway, and installs the skills and plugins you pick. Setup works on macOS, Windows, and Linux; on Linux, use Anthropic's official Desktop beta.

Before you start, know one thing: routing models through the LLM Proxy switches Desktop to third-party inference mode. That mode keeps its own conversation history, so your Claude.ai conversations do not show up there at first. You can [import them](#import-conversations), and you can [switch back](#revert) at any time. If you connect only the tools, Desktop stays in its normal mode.

## Requirements

- Claude Desktop. The installer uses Desktop's built-in runtime, so you do not need Node.js, Python, or Claude Code.
- An existing Claude subscription, unless your admin set up [API-key inference](#api-key-inference).
- HTTPS for the MCP Gateway sign-in, also for local deployments. For development, put a trusted local HTTPS reverse proxy in front of Archestra. Inference alone also works over HTTP on `localhost` and loopback IP addresses.
- An Anthropic proxy that forwards to Anthropic, without a Vertex AI endpoint override.

## Set Up Claude Desktop

Finish any active Desktop tasks first: setup closes Desktop.

1. Open **Connect** and select **Claude Desktop**. To pick another gateway or leave parts out, use **Choose what to include**.
2. On the computer you are setting up, click **Download installer**.
3. In Claude Desktop, open **Settings → Extensions** and install the downloaded `.mcpb` file.
4. The setup helper opens your browser. Sign in and confirm the restart.
5. After Desktop restarts, [sign in to the gateway](#tools-and-skills).

You can remove the setup helper from Desktop's Extensions settings afterward. Removing it does not revert your inference settings.

What the installer does:

- It checks inference before it changes your configuration.
- It backs up each configuration file it changes with a `.before-archestra` suffix, and leaves profiles you created yourself alone.
- It quits and restarts Desktop. If macOS refuses to quit Desktop automatically, the installer waits for you to quit it from Desktop's menu. On Windows, it also closes Desktop in the system tray, the way Windows closes apps before an update, and forces Desktop to quit if it is still running after about 20 seconds.
- Running setup again replaces the connection it manages, including its gateway, skills, and plugins. Installing from another Archestra deployment replaces the previous one.

Keep the installer private: it holds a setup ticket. The ticket works once and expires after 15 minutes. If it expires, download a new installer.

### Terminal Setup

Choose **Use terminal setup** if Desktop cannot install extensions, for example with an existing third-party profile. It needs Python 3.9 or newer, and Claude Code for subscription sign-in. To set up another computer, switch between the Windows and the macOS / Linux command.

Terminal setup never forces Desktop to quit. On Windows, it asks you to choose **Exit** from the Claude icon in the system tray, and stops without changes if Desktop is still running after two minutes. Keep the command private too: it holds the same kind of setup ticket and expires after 15 minutes. Click **Regenerate** for a new one.

## Model Access

Your admin decides whether Desktop uses your Claude subscription or an API key.

### Subscription Inference

By default, setup uses your Claude subscription. Setup opens Claude's browser authorization page, which names the connection "Claude Code". You do not need the Claude Code CLI installed.

- Setup asks only for inference access.
- The token stays on your computer; you never copy it into Archestra.
- Running setup again reuses a valid token. If authorization expires or is revoked, run setup again.

Model access and usage limits come from your Anthropic account.

### API-Key Inference

When an admin picks provider keys for Claude Desktop under **Settings → Connect Page**, setup uses a personal Archestra virtual key backed by those keys instead. You need [`llmVirtualKey:create`](/docs/reference/permissions#llmVirtualKey:create). The installer applies the key without a Claude subscription sign-in.

<span id="tools-and-skills"></span>

## Tools, Skills, and Plugins

1. After Desktop restarts, open **Settings → Connectors** and select the gateway's connector. It is named **archestra** for your personal gateway, or after the gateway you picked.
2. Sign in.
3. In each conversation, turn the connector on under **+ → Connectors**. A checkmark in Settings means the connector is connected, not that the conversation uses it.
4. Ask Claude to list the gateway's tools.

After you download the installer or copy the command, **Connect** shows these steps with a starter prompt for your first conversation.

When [Guardrails](/docs/agents/guardrails) are on, Desktop's **Code** and **Cowork** sessions need this connector turned on to receive remedy plans and approval reviews.

The skills and [plugins](/docs/agents/plugins) you selected on **Connect** install automatically after Desktop restarts. Plugins show under **Customize → Plugins**. Setup pins the selected snapshot; set up again from **Connect** to install an updated one.

## Verify the Connection

Send `Reply with connection verified.` In **Logs**, pick the **LLM Proxy** type and filter the client apps to **Claude Desktop**. The request shows its response and billing mode; subscription requests show subscription billing. Claude Code has a separate filter, and older requests with generic Claude attribution appear as **Claude Code**.

## Import Conversations

Setup turns on **Settings → Import** in Desktop. Desktop also offers an import when you start a new chat or task. You can import:

- Your Claude.ai chats and projects, after you sign in to Claude.ai there.
- A Claude.ai data export.
- Earlier Cowork and Code sessions from this computer.

Import is a one-time copy, not a sync. Run it again any time to add newer conversations; it skips the ones already imported. New messages in a conversation you already imported are not copied. Conversations you start in third-party mode stay on this computer and never appear on Claude.ai.

Importing from Claude.ai needs network access to `claude.ai`, `api.anthropic.com`, and `storage.googleapis.com`. Claude.ai can refuse or delay an export, for example when your organization turns off data export.

## Revert

To return to standard Claude Desktop, choose Anthropic sign-in on Desktop's sign-in screen and sign in with your original Claude account. Setup and import delete nothing, so your Claude.ai history is still there. This is [Anthropic's documented return path](https://claude.com/docs/third-party/claude-desktop/installation#single-machine-setup). If your Desktop version does not show that option, or your organization's policy hides Claude sign-in, contact your administrator or Anthropic support.

- Keep the `Claude-3p` application data directory. Deleting it can remove conversations you created in third-party mode.
- Removing the setup extension alone does not revert your inference settings.
- To use another third-party profile, select it in **Configure Third-Party Inference** and restart Desktop.
- To return to another Archestra deployment, run its installer again.
- The `.before-archestra` backups hold your earlier configuration files, not your conversation history.
