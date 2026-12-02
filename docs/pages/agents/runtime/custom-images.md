---
title: Custom Images
description: Run your own coding agent image in Agent Runtime
order: 3
beta: "Agent Runtime is in Beta and requires the [Agent Sandbox controller](/docs/agents/runtime/setup#cluster-prerequisites)."
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

The built-in images cover Claude Code, Codex, OpenCode, and the rest, with Node.js, Python, and Rust already installed. Sometimes you need more: a Go or Java compiler baked into the container, internal CLI tools, or an entirely different coding agent.

Bring any container image with `/bin/sh` and `tmux` on `PATH` that keeps working files under `/home/node`. You can attach it to one agent or publish it as a shared runtime template under **Settings → Agents → Runtimes** (needs [`organizationSettings:update`](/docs/reference/permissions#organizationSettings:update)). Archestra supplies the live terminal, persistent storage, LLM Proxy, and MCP Gateway.

## Add a Toolchain

The simplest way to add a compiler such as Go is to extend a maintained image so you keep its coding agent and launcher intact:

```dockerfile
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends golang-go \
 && rm -rf /var/lib/apt/lists/*
USER 1000:1000
```

Push the image where your Kubernetes cluster can pull it, then point your agent or custom runtime at it while keeping the same command and inference protocol. For the full [image contract](https://github.com/archestra-ai/archestra/blob/main/platform/docker_images/agent/runtime-contract.md) and [maintained images](https://github.com/archestra-ai/archestra/blob/main/platform/docker_images/agent/README.md), see the repository.

## Run on Personal Claude Subscriptions

If your custom image wraps Claude Code, people can still run it on their own Claude Pro or Max plan instead of a company API key. Each person signs in once, and their OAuth token stays inside Archestra - the container only sees a short-lived run key that the LLM Proxy swaps for their real token on each request.

Allow personal Claude subscriptions in the runtime's or agent's [account settings](/docs/agents/runtime#choose-the-account-a-run-uses). Until you allow it, a custom image always bills a company API key. Only turn this on for images that actually run Claude Code.

During a subscription run, Archestra omits `ANTHROPIC_API_KEY` and passes these environment variables instead:

| Variable | What It Holds |
| --- | --- |
| `CLAUDE_CODE_OAUTH_TOKEN` | Short-lived run key that the LLM Proxy swaps for the person's Claude token. |
| `ANTHROPIC_BASE_URL` | Agent's LLM Proxy endpoint. |
| `ANTHROPIC_CUSTOM_HEADERS` | Run headers Claude Code must send, including the run key. |
| `ARCHESTRA_AGENT_RUNTIME_CLAUDE_AUTH` | `subscription`. |

Pass `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_BASE_URL` through to Claude Code unchanged (do not set `ANTHROPIC_API_KEY`), and keep the existing lines in `ANTHROPIC_CUSTOM_HEADERS` while appending the [run headers](#send-the-run-headers).

## Send the Run Headers

Images built on a maintained base image send these automatically. If you build an image from scratch, send four headers from the container's environment variables on every LLM Proxy and MCP Gateway request so logs group together and [Guardrails](/docs/agents/guardrails) can verify the run:

| Header | Environment Variable | Purpose |
| --- | --- | --- |
| `X-Archestra-Run-Id` | `ARCHESTRA_AGENT_RUNTIME_TASK_ID` | Groups one turn's model and tool calls in logs. |
| `X-Archestra-Session-Id` | `ARCHESTRA_AGENT_RUNTIME_WORKSPACE_ID` | Groups the whole conversation across follow-ups. |
| `X-Appa-Session-ID` | `ARCHESTRA_AGENT_RUNTIME_WORKSPACE_ID` | Identifies the Guardrails session. |
| `X-Archestra-Runtime-Binding` | `ARCHESTRA_AGENT_RUNTIME_BINDING` | Turn-scoped proof required by Guardrails on every model call. |

Read `ARCHESTRA_AGENT_RUNTIME_BINDING` fresh on every turn (a copy from an earlier turn is rejected), and never print or forward it outside the supplied LLM Proxy and MCP Gateway.
