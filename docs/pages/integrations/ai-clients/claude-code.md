---
title: Claude Code
description: Connect Claude Code with subscription or API-key inference
order: 1
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Claude Code can route model requests through Archestra while using your Claude subscription or an Archestra virtual key. Connect also installs the MCP Gateway and selected shared skills.

## Requirements

Install Claude Code and sign in to your Claude account for subscription inference. You need access to a running Archestra deployment. For virtual-key inference, an administrator must first configure the provider key in Archestra.

## Connect

1. Open **Connect** in Archestra and select **Claude Code**.
2. Copy the command and run it in a terminal. It opens an approval page in your browser.
3. On the approval page, click **Approve connection**. To change the gateway or leave out the proxy or skills first, open **Setup options**. If your admin picked provider keys for Claude Code, its models use an Archestra virtual key. Otherwise Claude Code keeps your own subscription or key.
4. When the installer asks **Sign in now?**, press Enter. Sign in to Archestra in the browser and approve the gateway connection. If you skipped it, start Claude Code, run `/mcp`, select the Archestra gateway, and choose **Authenticate**.
5. When the installer asks **Start Claude Code now?**, press Enter. Claude Code starts a new session with the updated settings. On Windows, or if you answer no, open a new terminal and run the `claude` command the installer prints last.

Setup backs up `~/.claude/settings.json` to `~/.claude/settings.json.archestra-backup` before its first change. To disconnect, press `C` in the launch check that runs each time Claude Code starts, and select the connection to remove. To restore settings manually, copy the backup over `settings.json` and remove the gateway with `claude mcp remove --scope user <gateway>`; `<gateway>` is its name in `/mcp`.

## Verify the Connection

Send `Reply with connection verified.` In Archestra, open **Logs → LLM Proxy** and find the Claude Code request. A response with subscription billing confirms subscription routing; a virtual-key request confirms API-key routing.

Run `/mcp` and confirm that the gateway is connected. Enable the gateway if it is disabled. Ask Claude Code to list the tools available from that gateway. The list reflects the tools assigned in Archestra and your permissions.

If inference works but tools do not, authenticate the gateway separately. If no request appears in the proxy logs, check that you started a new session and that another Claude configuration does not override the generated settings.

## Code Mode on Amazon Bedrock, Microsoft Foundry or Google Vertex AI

[Code Mode](https://code.claude.com/docs/en/code-mode) is off whenever Claude Code reaches its provider through a gateway URL: with `ANTHROPIC_BASE_URL`, `ANTHROPIC_BEDROCK_BASE_URL`, `ANTHROPIC_FOUNDRY_BASE_URL` or `ANTHROPIC_VERTEX_BASE_URL` pointing at Archestra, Claude Code starts with *"it isn't offered yet through a gateway or proxy"*. Code Mode stays available when Claude Code keeps the provider's own URL and goes through an HTTPS proxy, so Archestra can serve it that way.

An administrator first turns on the LLM Proxy's [HTTPS proxy](/docs/admin/deployment/configuration#ARCHESTRA_LLM_PROXY_HTTPS_PROXY_PORT) and its CA. Then, on each computer:

1. Download the CA certificate: `curl -o ~/.archestra-ca.pem http://<archestra-host>:<https-proxy-port>/ca.pem`.
2. In the `env` block of `~/.claude/settings.json`, remove `ANTHROPIC_BASE_URL`, `ANTHROPIC_BEDROCK_BASE_URL`, `ANTHROPIC_FOUNDRY_BASE_URL`, `ANTHROPIC_VERTEX_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` and any `Authorization` line in `ANTHROPIC_CUSTOM_HEADERS`, then set:

   | Variable | Value |
   | --- | --- |
   | `HTTPS_PROXY` | `http://archestra:<virtual-key>@<archestra-host>:<https-proxy-port>` |
   | `NODE_EXTRA_CA_CERTS` | the path of the CA certificate from step 1 |
   | `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE` | `1` |

   For Amazon Bedrock, also set `CLAUDE_CODE_USE_BEDROCK=1`, `AWS_REGION` to any Bedrock region, and `AWS_BEARER_TOKEN_BEDROCK` to the virtual key. For Microsoft Foundry, set `CLAUDE_CODE_USE_FOUNDRY=1`, `ANTHROPIC_FOUNDRY_RESOURCE` to any resource name, and `ANTHROPIC_FOUNDRY_API_KEY` to the virtual key. For Google Vertex AI, set `CLAUDE_CODE_USE_VERTEX=1`, `CLOUD_ML_REGION` and `ANTHROPIC_VERTEX_PROJECT_ID` to any values, and `CLAUDE_CODE_SKIP_VERTEX_AUTH=1`: the HTTPS proxy authenticates Vertex calls with the virtual key in `HTTPS_PROXY` and drops any Google token. The virtual key must map a Bedrock key for Bedrock, and an Anthropic key for Foundry or Vertex AI: one whose base URL is your Foundry resource, or the server's [Anthropic on Vertex AI](/docs/llm-proxy/providers/anthropic#anthropic-on-vertex-ai) setup. Archestra sends the call to that key's provider, whatever region, resource or project Claude Code names.
3. Start Claude Code with a model that Code Mode supports, for example `claude --model claude-opus-5-5`, and choose **Yes, turn on Code Mode**.

Each model call then appears in **Logs → LLM Proxy** like any other. In Code Mode, Claude calls only two tools, `REPL` and `Poll`, and runs the shell commands and file edits inside the JavaScript it sends to `REPL`. Tool rules in [Guardrails](/docs/agents/guardrails) see the `REPL` call and its code, not each command inside it.

Code Mode with an Anthropic API key is not covered: Claude Code also sends that key to Anthropic's own account endpoints, which an Archestra virtual key cannot answer, so the HTTPS proxy passes `api.anthropic.com` through untouched.

## Gateway Tool Permissions

Setup lets Claude Code run gateway tools through [`run_tool`](/docs/reference/archestra-mcp-server#run_tool) without asking each time. A permission prompt or Claude Code's auto mode then does not stop a task such as a [handoff](/docs/agents/runtime/handoff) halfway. Setup adds the allow rule to `permissions.allow` in `settings.json`.

What to know:

- The rule covers every tool on the gateway. A Claude Code rule cannot match a tool's arguments, so it cannot be narrower.
- Your access rules and [Guardrails](/docs/agents/guardrails) still apply to each call.
- To approve each call yourself, run `/permissions` in Claude Code and add the same rule as an ask rule. An ask rule wins over an allow rule.
- When white-labeling changes the gateway's tool names, the launch check moves the rules setup added to the new names. Rules you added yourself stay as they are.
- If an ask or deny rule in `~/.claude/settings.json` names one of these tools under its old name, the launch check leaves setup's rule for that tool under the old name too. Otherwise the moved rule would allow calls your rule no longer matches. Rename your rule to the new name, and the next launch moves setup's rule.
- The launch check reads only `~/.claude/settings.json`. Rename an ask or deny rule for these tools in project, local or managed settings yourself when the names change.
