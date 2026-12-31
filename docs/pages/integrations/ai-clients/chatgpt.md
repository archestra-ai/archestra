---
title: ChatGPT
description: Bring your gateway and skills into ChatGPT, and check the desktop app's tool calls with Guardrails
order: 4
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

ChatGPT runs in two places, and each connects to Archestra differently:

- **Work and Codex in the desktop app** run on your computer. One setup command routes their model requests through the [LLM Proxy](/docs/llm-proxy), connects your gateway, and installs the Archestra plugin with your skills. [Guardrails](/docs/agents/guardrails) then check every tool call, such as a shell command in a Work task.
- **Chats and dots** run on OpenAI's servers. Upload the Archestra plugin to bring your gateway's tools and your skills there. Guardrails do not check these conversations.

<a id="local-work-inference"></a>

## Connect the Desktop App

You need:

- The `codex` CLI on your `PATH`.
- Node.js 18 or newer.
- An Archestra URL on HTTPS. Plain HTTP works only on `localhost`.

Then:

1. On **Connect**, select **ChatGPT**. Keep **LLM proxy** on under **Choose what to include**.
2. Click **Copy** and run the command in a terminal on the computer with the desktop app. Review and approve the ChatGPT setup in your browser.
3. Sign in to the gateway when asked. Setup routes model requests through Archestra, connects the gateway, and installs the Archestra plugin through ChatGPT's native marketplace, with the gateway, an onboarding workflow, and the shared skills you selected. You do not upload a plugin ZIP for desktop conversations.
4. Restart ChatGPT and start a Work task. Its requests show the ChatGPT client in the [logs](/docs/insights/logs).

Setup changes `~/.codex/config.toml`, so Codex CLI on the same computer uses the same settings.

### Sandbox Check

Before it changes any settings, setup checks that Codex's sandbox works:

- **Linux:** setup runs a harmless command through Codex's sandbox.
- **Windows with Codex in WSL:** setup runs the desktop app's Linux Codex sandbox in WSL's default distribution. If your desktop project uses another distribution, set `$env:ARCHESTRA_CODEX_WSL_DISTRIBUTION = "YourDistribution"` in PowerShell before running setup.

To find the desktop app's executable, setup reads its recent launch logs or a single cached installation. If setup cannot find it, open a local Work or Codex conversation once, then retry. To name the executable yourself, set `$env:ARCHESTRA_CODEX_WSL_EXECUTABLE` to its absolute Linux path before running setup.

A failed check stops setup and prints repair steps:

- On Ubuntu or Debian, run `sudo apt install bubblewrap` in the checked Linux environment, then rerun setup.
- For namespace errors, follow OpenAI's [sandbox prerequisites](https://learn.chatgpt.com/docs/sandboxing#prerequisites).

### Windows and WSL

Use the Windows command, also when ChatGPT runs Codex in WSL. Codex in WSL cannot read Windows Credential Manager, so setup signs in to the gateway with Codex's `mcp_oauth_credentials_store=file` setting. Codex then saves the sign-in in `.credentials.json` in your Codex folder, where both Codex for Windows and Codex in WSL read it.

<span id="install-the-plugin"></span>

## Install the Plugin for Web Chats and Dots

You need:

- A ChatGPT account that permits plugin archive uploads and custom MCP servers. If uploads are restricted, ask your workspace administrator to upload the plugin for you.
- A public HTTPS connection base URL, configured by your Archestra administrator. The plugin uses this concrete gateway URL.
- Automatic OAuth client registration, which Archestra enables by default. If your deployment disables it, use a pre-registered connection that you configure separately.
- For a private deployment, a Secure MCP Tunnel connection configured in ChatGPT. The plugin does not set up a tunnel, and ChatGPT cannot reach a `localhost` URL.

Then:

1. On **Connect**, select **ChatGPT**, then **Using ChatGPT on the web? Download the plugin**. Use **Choose what to include** to change the gateway or leave skills out.
2. Download the plugin. The ZIP holds the gateway URL, OAuth settings, and copies of your accessible portable skills, with their scripts and reference files. It holds no OAuth access tokens or client secrets.
3. In [ChatGPT Plugins](https://chatgpt.com/plugins), choose **Upload plugin archive** and upload the ZIP.
4. Review the plugin, install it, and connect your gateway account through OAuth. Start a web chat or dot with the plugin selected.

A dot needs the plugin connected in its own configuration, as your workspace policy allows. **Download again** gives you another copy with your current selections. OAuth approval and workspace policy stay in ChatGPT. For the package format, see OpenAI's [plugin packaging guide](https://developers.openai.com/plugins/build/plugins).

## Skills and Updates

The plugin always includes a gateway setup workflow, even when you leave shared skills out. It guides desktop setup and sandbox repairs. Web chats and dots do not need any local Linux packages.

Shared skills are a snapshot of the standalone skills you can read. To pick up skill changes, download the plugin again and upload the new archive. Some skills are left out, each with a notice:

- Templated and agent-bound skills, because they need Archestra to activate them.
- Skills whose name is not a portable skill name: up to 64 lowercase letters and digits, with single hyphens between words. Rename a skill to include it.

Removing the uploaded plugin removes its bundled skills. Also remove its connection from any dot that uses it.

## Disconnect This Computer

The disconnect command restores the local settings that desktop setup added.

1. On **Connect**, select **ChatGPT** and open **How it works** in the disconnect area. When clients are connected, it is inside **Manage**. Run the cleanup command on the computer where you ran setup.
2. Restart ChatGPT. Cleanup removes the connection plugin and marketplace, signs out of the gateway, restores model routing, and removes the startup check. Your other plugins and your ChatGPT account sign-in stay.
3. In **Manage**, choose **Disconnect**, then **Revoke access** to revoke the server-side connection and skill links.

The ChatGPT desktop app and Codex share these local settings and the gateway sign-in, so cleanup disconnects both. If you also uploaded the web plugin, remove it from ChatGPT Plugins and from any dots that use it.
