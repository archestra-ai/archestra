## Cursor Operational Reference

### Local Files and Setup

- **Hooks:** Setup registers the Guardrails hook in `~/.cursor/hooks.json` and stores the hook helper and its credential in `~/.cursor/archestra/`. Quit and reopen Cursor after setup so it loads the hooks.
- **MCP allowlist:** Setup writes `~/.cursor/permissions.json` with the gateway's tool search, tool runner, and Guardrails helpers so Cursor does not prompt twice before running them. That file replaces the MCP allowlist in Cursor's settings; setup copies existing allowed tools into it, or prints the entries to add manually if it cannot read them.
- **Archestra models reachability:** When routing Cursor through the LLM Proxy, Archestra must be reachable from the internet because Cursor's servers send the model requests.
- **Switching model modes:** Cursor's custom API key setting applies to every model, and Cursor's own models refuse to run with a custom key. Re-run setup from **Connect** with **LLM proxy** toggled off to return to your Cursor plan.

### Session Tracking on Archestra Models

On Cursor's own models, the local hook identifies each chat directly. On Archestra models, Cursor's servers omit the chat ID, so Guardrails derive the session in two steps:

1. A new chat starts a session keyed by its first message.
2. Once the chat makes a tool call, it moves to a dedicated session keyed by that call while keeping the first session's restrictions.

Details for chats on Archestra models:

- Editing the first message before the first tool call starts a new session.
- Two chats with the exact same opening message share a session until each makes a tool call.
- Subagent requests carry no parent chat ID, so Guardrails evaluate each subagent as its own session.

### Subagents on Cursor's Own Models

- Subagents share the parent chat's session at every nesting depth: restrictions flow both ways between parent and child.
- Return declarations from other clients do not apply because Cursor does not expose a subagent's reply to hooks before passing it to the parent.
- Subagents cannot show approval prompts in the main chat, so they hand blocked calls back to the main agent to ask the user.

### Approvals and Session Marks

- **Review form:** Blocked calls show a short MCP gateway form with **Inspect**, **Allow**, and **Deny**. Long values appear as their size; **Inspect** prints the full call in the chat before offering **Allow**.
- **Marks:** Hooks cannot inject text directly into Cursor chats, so the hook asks the model to display `protected session` (with its code) at the start of the first reply after a tool call, and `started subagent` / `finished subagent` inside a subagent's view. The hook retries the session mark request on each tool result for up to three replies. Because the model writes these marks, treat them as an indicator and rely on the Guardrails log as the authoritative record.

### Web Search and Fetch Details

- `cursor_web_search` and `cursor_web_fetch` run Cursor's native web search and fetch through a confined headless `cursor-agent` process on your Cursor plan. No third-party search provider is involved.
- **Policy evaluation:** On Cursor's own models, the hook evaluates both tools as your policy's web search and URL fetch rules (including output sanitizers), and logs the headless CLI run as a subagent of the chat. On Archestra models, the LLM Proxy evaluates both tools as MCP tools under their own names, and the headless CLI run is checked as its own session.
- **Setup and recovery:** Setup waits for Cursor to close before disabling Cursor's native web switches, installs `cursor-agent` if missing, and signs it in to Cursor and the gateway. If `cursor-agent` is missing or signed out later, the tools prompt the agent to call `cursor_web_setup` and fall back to Cursor's browser tool in the meantime.
- **Model override:** If your Cursor plan does not include Auto, set `ARCHESTRA_CURSOR_WEB_MODELS` in the `env` block of the web tools server inside `~/.cursor/mcp.json`.
- **Direct CLI chats:** Chats started directly with `cursor-agent` load the same hook, keep gateway sign-ins per folder (run `cursor-agent mcp login <gateway>` in new folders), and retain access to Cursor's native CLI web tools because `cursor-agent` has no switch to disable them.

### Disconnect Mechanics

- The cleanup prompt runs `~/.cursor/archestra/disconnect.cjs`, preserving your own MCP servers, hooks, skills, allowlist entries, and `cursor-agent` installation/Cursor sign-in.
- The script waits in the background (up to a day) to re-enable Cursor's native web search and web fetch switches once Cursor quits. If the computer restarts first or Cursor cannot run the prompt, run the terminal fallback command shown in the Disconnect dialog (which waits up to two minutes for Cursor to close).
- The hook caches the disconnect chat's ten-minute exemption deadline locally, so cleanup finishes even if Archestra becomes unreachable or access is revoked partway through.
- Manually remove any custom text added to **Customize → Rules → User Rules** or plugins installed under **Customize → Plugins**. Plugins installed by other connected apps (such as `~/.claude/plugins`) are removed by disconnecting that app.
