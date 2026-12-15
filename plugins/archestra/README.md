# Archestra for Claude Code

Use ordinary Claude Code subagents. A short Haiku request decides whether each
eligible task stays local or runs on one of your Archestra agents. Claude Code
manages the subagent and its background notifications. The plugin can use
an Archestra MCP Gateway or an agent's A2A endpoint.

## Install and choose agents

Use Claude Code with JavaScript hook modules and Node.js 20+ (tested with
Claude Code 2.1.348 and Node.js 24). From the repository root, install once.

```sh
claude plugin install archestra --marketplace "$PWD"
```

If you already installed from this checkout, run
`claude plugin update archestra@archestra-ai` instead.

### Discover agents via MCP

Copy the HTTPS URL from your MCP Gateway's **Connect** tab. Use a personal
platform token with access to the gateway and agents. The plugin calls
`list_agents`, `start_agent_run`, `get_agent_run`, `steer_agent_run` and
`cancel_agent_run` directly or through `archestra__run_tool`.
It uses the gateway's stateless HTTP protocol (2026-07-28) and needs no
local MCP server or Handoff skill.

**Use a gateway without subagent load balancing to target specific agents.**
A gateway can reassign a task even when given an explicit agent ID. If the
returned ID differs, the plugin requests cancellation and reports the run.
By that point the other agent may already have received the task.

In Bash or Zsh, paste the token at the hidden prompt. Keep it out of chat,
command arguments and plugin settings.

```sh
printf 'Archestra token: '
read -rs ARCHESTRA_MCP_TOKEN
export ARCHESTRA_MCP_TOKEN
echo
```

Run the picker and enter your trusted gateway URL when prompted.

```sh
node plugins/archestra/setup.mjs
```

The picker shows runtime agents with names, models when known and IDs.
For example, enter `2=review,1=code` to select two agents and set their
aliases. The first is the default for direct requests. Enter a routing
prompt or press Enter to keep the English default. The picker saves the
gateway, selected IDs, aliases and prompt in Claude Code's user settings.

Start `claude` in the same shell and try
`/archestra:delegate @review Reply with exactly ARCHESTRA_OK.`
Export the token again when starting from a new shell.

Run the picker again to refresh the list. A new selection replaces the
previous list. Enter `+3=docs` to add a third agent or press Enter to keep
the selection. The gateway returns up to 100 matches. Use
`node plugins/archestra/setup.mjs --name Reviewer` to narrow the search or
`--gateway URL` to switch gateways. Finish active tasks before switching.

### Use direct A2A

Leave **Archestra MCP Gateway** empty and set the agent URLs in **Archestra
agents**. Copy each agent's page link from **Studio → Agents**. For example:

```text
review=https://archestra.example.com/agents/REVIEW_UUID, code=https://archestra.example.com/agents/CODE_UUID
```

Export your personal platform token as `ARCHESTRA_A2A_TOKEN` in the shell
that starts Claude Code. Existing A2A settings keep working.

## Change routing

Open `/config` in Claude Code or run `/plugin configure archestra@archestra-ai`.
Edit **Archestra agents** and **Routing prompt** in your user settings.

Use comma-separated `name=UUID` pairs with a gateway or `name=URL` pairs
from one instance for direct A2A. Names start with a letter and can include
letters, digits, underscores and hyphens. Remove a pair to remove an agent.

In **Routing prompt**, describe when to use each agent. The default is in
English. For example, use this policy with the names above.

> Send independent reviews of public repositories to review and authorized GitHub branch work to code. Keep all other tasks local.

You can also change either field from the shell. Omitted fields keep their values.

```sh
claude plugin configure archestra@archestra-ai --json
echo '{"prompt":"Use review for public code reviews. Keep other tasks local."}' | claude plugin configure archestra@archestra-ai --values-stdin
```

Haiku receives the names, policy, task and description. It can select a configured
name or LOCAL. Each new task reads the current settings. Restart Claude Code
to refresh instructions for the parent. Follow-ups and cancellation stay with
the original endpoint. Keep that agent configured until its tasks finish.

Without a gateway or agent list the plugin still supports `ARCHESTRA_A2A_URL` and the
previous single-agent configuration in `~/.archestra/delegate.json`.
The file's `instructions` field applies to all remote workers.

For example, ask Claude to “use a subagent to review the public README at
https://github.com/archestra-ai/archestra and suggest three improvements.”
The parent learns to give self-contained prompts, include repository URLs,
keep secrets local and report verified results. The remote worker sees the
delegated prompt and its own workspace. No checkout or transcript is uploaded
automatically. Review the agent's credentials before enabling automatic routing.

Automatic routing applies to ordinary top-level general-purpose agents.
Specialists, nested agents, forks, teams and isolated worktrees keep their
normal behavior. A missing configuration, unavailable router or ambiguous
decision leaves ordinary work in Claude. Explicit requests bypass Haiku.
After a remote start, the plugin reports failures without repeating the work.

## Explicit requests

```text
/archestra:delegate Explain how to test an HTTP retry loop with a fake clock.
/archestra:delegate @review Check the published README of OWNER/REPO.
/archestra:delegate @code branch OWNER/REPO Fix the retry loop and add a regression test.
/archestra:delegate @code resume TICKET
```

These commands use the `archestra:remote` subagent. You can ask Claude to use it
by name. Keep the complete ticket to resume polling after an interruption.
The plugin also returns a link to the run.

With a gateway, **SendMessage** sends `steer_agent_run` during execution
or continues the same run while its workspace is retained. **TaskStop**
requests cancellation through `cancel_agent_run`.

With A2A, **SendMessage** queues a follow-up until the current turn finishes
and starts a new task in the same context. **TaskStop** calls `CancelTask`.
Cancellation cannot undo a push. The plugin leaves approval decisions to you.

## GitHub branches

Give the remote agent a repository-scoped `GITHUB_TOKEN` with Contents read/write
access through [Archestra credentials](../../docs/pages/agents/runtime/index.md#clone-a-private-github-repository).
Sign in locally with `gh auth login` for read access to the same repository.

The `branch OWNER/REPO TASK` prefix after the optional agent name selects branch mode. The
parent is instructed to use it only with explicit user authorization. The worker
is asked to start from the default branch, test, commit and push a unique
`archestra/<uuid>` branch without a PR. These instructions guide the model.
Use GitHub permissions and branch protection to enforce write restrictions.
Local `gh` checks the exact ref on github.com and reports its SHA. If verification
fails, check local access and resume the same ticket.

## Local checks

```sh
claude plugin validate --strict .
claude plugin validate --strict plugins/archestra
claude plugin test plugins/archestra
node --test plugins/archestra/*.test.mjs
```
