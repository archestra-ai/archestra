# Experimental Archestra Handoff for Claude Code

Use ordinary Claude Code subagents. A short Haiku request decides whether each
eligible task stays local or runs on one of your Archestra agents. Claude Code
manages the subagent and its background notifications. The plugin connects to
Archestra through your MCP Gateway.

## Install and configure

### 1. Prepare Archestra

You need the Archestra CLI on your PATH, Node.js 20+ and a signed-in Claude Code CLI with JavaScript hook support. Get the Archestra CLI from **Connect** on your Archestra instance if you don’t have it yet.

1. In **Agents**, choose an agent with a dedicated runtime and working model credentials. To create one, open **Add Agent → Agent Runtimes → Claude Code**.
2. Open **MCP Gateways → My Gateway** or choose a shared gateway. In **Settings → Agents → Agent access**, check that the gateway can reach your agent. In **Manual** mode, use **Add agent**.
3. Under **Settings → Tools & Knowledge**, enable `list_agents`, `start_agent_run`, `get_agent_run`, `steer_agent_run` and `cancel_agent_run`. Adding an agent does not enable these tools.
4. Set **Agent Runtime Delegation** to **Direct** so the gateway respects the agent you pick. With load balancing, a different agent can receive the task before the plugin detects the mismatch and requests cancellation.

### 2. Install the plugin

Run this from any directory in your terminal.

```sh
archestra plugin install experimental-archestra-handoff
```

Before making any changes, the CLI asks for confirmation.

```text
this is experimental feature, it might and will be broken in fugure releases
proceed? y/n
```

Enter `y` to continue or `n` to cancel. The CLI installs `experimental-archestra-handoff` for your Claude Code user profile and starts interactive setup.

To upgrade, run the same command with the updated Archestra CLI. Press Enter to keep your saved gateway, agents and routing prompt. Start a fresh Claude Code session to load the update.

### 3. Choose a gateway and sign in

On first use, paste the URL from **MCP Gateways → your gateway → Connect**. It looks like `https://archestra.example.com/v1/mcp/my-gateway`. For a local deployment, paste the URL as shown, even if the browser uses a different localhost port. If the CLI lists a gateway you already configured in Claude Code, enter its number instead.

Approve access in the browser, then return to the terminal. The CLI saves the OAuth credentials privately on your computer and refreshes them when available. Your deployment needs to allow dynamic OAuth client registration.

If the CLI lists missing tools, enable them in the gateway settings, save and press Enter to retry. You can also paste a different gateway URL at that prompt.

### 4. Choose agents and edit the routing prompt

The picker lists runtime agents with names, models when available and IDs. Use the numbers from your list. You choose the alias after `=`. For example, `2=code` gives agent 2 the local alias `@code`. You can use any short name starting with a letter.

| Enter | Effect |
| --- | --- |
| `1=review` | Select agent 1 and call it `@review`. |
| `1=review,2=code` | Select two agents. The first becomes the default for direct requests. |
| `+3=docs` | Add agent 3 to a saved selection. |

At **New routing prompt**, press Enter to keep the English default or type your own policy. For example, with `review` and `code` selected, try this one.

> Send reviews of published code to review. Send explicitly authorized GitHub branch work to code. Keep everything else local.

The router automatically receives the latest available **5-hour and 7-day Claude subscription limits** at each automatic decision. It sees the percentages used and remaining and any known reset times. Missing or expired data appears as `unknown`. You can refer to the limits in plain English, for example:

> If less than 20% of my 5-hour Claude limit remains, send independent reviews to review. Keep the task local if usage is unknown or the work needs local files.

The plugin keeps these numbers out of the remote task. Explicit `@name` requests bypass the router. If Claude has already hit its limit, the routing model itself may be unavailable.

### 5. Verify the first run

After **Saved**, open a fresh Claude Code session in your project.

```sh
claude
```

In Claude Code, use the alias you chose in step 4.

```text
/experimental-archestra-handoff:delegate @review Reply with exactly ARCHESTRA_OK.
```

Expect `ARCHESTRA_OK` and a link to the run. Open it to confirm which agent ran the task. To test automatic routing with the example policy, try this prompt and look for **Delegating to @review**.

```text
Use a general-purpose subagent to review the public README at https://github.com/archestra-ai/archestra and suggest three improvements.
```

### 6. Change settings later

```sh
archestra plugin configure experimental-archestra-handoff
```

Press Enter to keep the current selection. A new list replaces it. Use `+` to add an agent. Enter `/default` at the routing prompt to restore the English default. You can also edit **Routing prompt** under `/config` in Claude Code. Finish active runs before changing gateways or removing agents.

Haiku receives the names, policy, task and description. It can select a configured
name or LOCAL. Each new task reads the current settings. Restart Claude Code
to refresh instructions for the parent. Follow-ups and cancellation stay with
the original endpoint. Keep that agent configured until its tasks finish.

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
/experimental-archestra-handoff:delegate Explain how to test an HTTP retry loop with a fake clock.
/experimental-archestra-handoff:delegate @review Check the published README of OWNER/REPO.
/experimental-archestra-handoff:delegate @code branch OWNER/REPO Fix the retry loop and add a regression test.
/experimental-archestra-handoff:delegate @code resume TICKET
```

These commands use the `experimental-archestra-handoff:remote` subagent. You can ask Claude to use it
by name. Keep the complete ticket to resume polling after an interruption.
The plugin also returns a link to the run.

When Claude Code requires `SubagentHandback`, the plugin sends the full result
through that tool. If a report goes missing, send exactly `ARCHESTRA_REPORT`
with **SendMessage** to the same subagent. This reads the latest result without
starting another remote turn. If you have the ticket, `@code resume TICKET`
also works in a new session with the same agent.

**SendMessage** sends `steer_agent_run` during execution
or continues the same run while its workspace is retained. **TaskStop**
requests cancellation through `cancel_agent_run`.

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
claude plugin validate --strict plugins/experimental-archestra-handoff
claude plugin test plugins/experimental-archestra-handoff
node --test plugins/experimental-archestra-handoff/*.test.mjs
```
