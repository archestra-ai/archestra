<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

## Deployment API and Settings Reference

Configure Guardrails mode, approval handling, and enforced marks in **Settings → Guardrails** or via [`PUT /api/guardrails-deployment`](/docs/reference/api/llm-proxy#tag/guardrails/PUT/api/guardrails-deployment):

- **`mode`:** `off`, `observe`, or `enforce`. A session keeps the Observe or Enforce mode it started with for its whole lifetime, and its subagents and forks inherit it. Changing `mode` affects new sessions only. In `observe`, policy rulings and label-narrowing offers apply automatically and record violations without stopping the agent. Hard safety checks still hold in `observe`: tools marked `blocked`, `enforcedMarks` and `enforced` tools, calls whose required annotator or fact source gave no answer (`missing_fact`), and raw child transcript files on disk (`tasks/a*.output` and `subagents/agent-*.jsonl`, which stay withheld in favor of verified subagent completions).
- **`personApproval`:** who answers in Enforce when a remedy plan needs a person:
  - `ask` (**Ask the person**): asks the person running the session.
  - `auto_unattended` (**Automatic in Agent Runtime**): approves for the agent in [Agent Runtime](/docs/agents/runtime) runs and asks a person everywhere else.
  - `auto_everywhere` (**Always automatic**): approves for the agent in every session.
  - [`ARCHESTRA_OPENAPPA_HUMAN_APPROVAL_MODE`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_HUMAN_APPROVAL_MODE), while set, pins `personApproval` and locks both the UI and API.
- **`enforcedMarks`:** up to 64 attention marks that the approvals of Observe, `auto_unattended`, and `auto_everywhere` never cover. A call needing one waits as in Enforce, for a person or an approver declared in the policy. Tools tagged `enforced` in the policy keep all their checks the same way.

If the active policy cannot accept the approvals added by Observe or `personApproval`, the save returns warnings and new sessions run under plain Enforce.

## Tightened Rules

- **Allow mode waives nothing:** `ARCHESTRA_OPENAPPA_SOFT_BLOCK_MODE` and `unapprovableBlockMode` do not waive refused calls. Use Observe to run without blocking.
- **A missing fact always refuses:** when the annotator or another required fact source gives no answer, the call does not run (including in Observe). The agent is told whether to retry now or wait for an administrator.
- **A yell only reports:** calling [`yell`](/docs/reference/archestra-mcp-server#yell) never lets a blocked call through and never turns Guardrails off for the session. If the deployment `mode` changed after the session started, [`yell`](/docs/reference/archestra-mcp-server#yell) notes the difference and tells the user to start a new session to pick up the new mode.
- **`X-Archestra-Unattended` is removed:** Agent Runtime runs are recognized by their credential, and only they count as unattended.
- **A subagent's narrowing answer is offered by default:** when [`execute_remedy_plan`](/docs/reference/archestra-mcp-server/guardrails#execute_remedy_plan) is available, subagent spawns default to `return_mode: "deferred"`. This applies across supported native clients (Claude Code `Agent`/`Task` and `Workflow`, Claude Desktop, Codex `spawn_agent`, OpenCode and Kilo `task`, GitHub Copilot CLI `task`, Grok `spawn_subagent`, Kimi Code `Agent` and `AgentSwarm`) and foreground Archestra delegation tools (`agent__*`, `self_fork`), and parallel spawns run concurrently under their stamped call IDs; detached Agent Runtime runs started via [`start_agent_run`](/docs/reference/archestra-mcp-server#start_agent_run) default to `"as_spoken"` unless an explicit return contract is declared. Each deferred subagent reads under its own limits without an upfront declaration. If its answer (or a workflow or swarm's combined result) would narrow the parent's label, the parent gets an Accept or Discard choice instead of the raw text. Accept delivers the answer and narrows the parent; Discard leaves the parent's label unchanged. Answers that do not narrow the parent arrive directly.
- **Explicit subagent return contracts:** when a parent wants an upfront return rule instead of a deferred offer, it can pass optional fields on the spawn call (applied and stripped by the proxy before the client runs the tool) or declare them right before a single spawn with [`execute_remedy_plan`](/docs/reference/archestra-mcp-server/guardrails#execute_remedy_plan): `return_mode` (`"deferred"`, `"as_spoken"`, or `"no_return"`), `return_label` (`{ trust, audience }` floor for as-spoken returns), `return_schema` (JSON Schema for `attest-schema` structured returns on single spawns), and `no_return: true` (takes nothing back when the subagent works through tools alone). Passing `return_mode: "deferred"` clears any unspent ahead declaration so the next spawn runs deferred.
