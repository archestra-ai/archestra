# Archestra for Claude Code

Use ordinary Claude Code subagents. A short Haiku request decides whether each
eligible task stays local or runs on one of your Archestra agents. Claude Code
manages the subagent and its background notifications. The plugin calls the
agent's A2A endpoint directly.

## Install and choose agents

Tested with Claude Code 2.1.348 and Node.js 24. Use a Claude Code build with
JavaScript hook modules and Node.js 20+. From the repository root, replace the
example URL with the link to your agent in **Studio → Agents**.

```sh
claude plugin install archestra --marketplace "$PWD" \
  --config 'agents=review=https://archestra.example.com/agents/AGENT_UUID'
```

Select a dedicated runtime with working model credentials. Copy your personal
platform token from **Show A2A details**. Enter it at the hidden prompt in the
shell that launches Claude Code. Keep this secret out of prompts and config.

```sh
printf 'Archestra token: '
read -rs ARCHESTRA_A2A_TOKEN
export ARCHESTRA_A2A_TOKEN
echo
claude
```

## Change routing

Open `/config` in Claude Code or run `/plugin configure archestra@archestra-ai`.
Edit **Archestra agents** and **Routing prompt** in your user settings.

In **Archestra agents**, add one `name=URL` per agent, separated by commas.
Use agent page or A2A URLs from the same instance. Names start with a letter
and can include letters, digits, underscores and hyphens. The first agent is
the default for explicit requests. Remove a pair to remove an agent.

```text
review=https://archestra.example.com/agents/REVIEW_UUID, code=https://archestra.example.com/agents/CODE_UUID
```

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

Without an agent list the plugin still supports `ARCHESTRA_A2A_URL` and the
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

**SendMessage** queues a follow-up until the current remote turn completes.
A follow-up starts a new task in the same A2A context while the workspace is
retained. It defaults to answer mode. **TaskStop** requests cancellation via
`CancelTask`. Cancellation cannot undo a push. Live steering and approval
decisions are outside this POC.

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
node --test plugins/archestra/runtime.test.mjs
```
