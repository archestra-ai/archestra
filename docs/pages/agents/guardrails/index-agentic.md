## Deployment API and Settings Reference

Configure Guardrails mode, approval handling, and enforced marks in **Settings → Guardrails** or via [`PUT /api/guardrails-deployment`](/docs/reference/api/llm-proxy#tag/guardrails/PUT/api/guardrails-deployment):

- **`mode`:** `off`, `observe`, or `enforce`. A session keeps the Observe or Enforce mode it started with, and its subagents and forks follow it; switching between them applies to new sessions.
- **`personApproval`:** who answers in Enforce when a remedy plan needs a person:
  - `ask` (**Ask the person**): asks the person running the session.
  - `auto_unattended` (**Automatic in Agent Runtime**): approves for the agent in [Agent Runtime](/docs/agents/runtime) runs and asks a person everywhere else.
  - `auto_everywhere` (**Always automatic**): approves for the agent in every session.
  - [`ARCHESTRA_OPENAPPA_HUMAN_APPROVAL_MODE`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_HUMAN_APPROVAL_MODE), while set, pins `personApproval` and locks both the UI and API.
- **`enforcedMarks`:** up to 64 attention marks that the approvals of Observe, `auto_unattended`, and `auto_everywhere` never cover. A call needing one waits as in Enforce, for a person or an approver declared in the policy. Tools tagged `enforced` in the policy keep all their checks the same way.

If the active policy cannot accept the approvals added by Observe or `personApproval`, the save returns warnings and new sessions run under plain Enforce.

## Removed Escape Hatches and Tightened Rules

- **Allow mode waives nothing:** [`ARCHESTRA_OPENAPPA_SOFT_BLOCK_MODE`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_SOFT_BLOCK_MODE) and `unapprovableBlockMode` do not waive refused calls. Use Observe to run without blocking.
- **A missing fact always refuses:** when the annotator or another required fact source gives no answer, the call does not run. The agent is told whether to retry now or wait for an administrator.
- **A yell only reports:** calling [`yell`](/docs/reference/archestra-mcp-server#yell) never lets a blocked call through and never turns Guardrails off for the session.
- **`X-Archestra-Unattended` is removed:** Agent Runtime runs are recognized by their credential, and only they count as unattended.
- **A background subagent's return is the agent's choice:** a background subagent (such as a delegated Agent Runtime run, or a Claude Code `Agent` call with `run_in_background`) is blocked until the agent picks how its answer comes back. There are three options, each declared right before the call with [`execute_remedy_plan`](/docs/reference/archestra-mcp-server/guardrails#execute_remedy_plan) or taken from the block's offers: `label` takes the answer as spoken, down to that label (such as `{trust: "suspicious"}`); `label` with `return_schema` takes only an answer that matches the schema; `no_return: true` takes nothing back, for a subagent that works through tools. A delegation made from inside a subagent is handled the same way.
- **A foreground subagent's narrowing answer is offered, not applied:** a subagent the parent waits for (a delegation that runs in Archestra, or a Claude Code `Agent` call in the foreground) needs no declaration. It reads under its own limits. If its answer would narrow the parent's label, the parent gets a notice instead of the answer, with an Accept and a Discard plan. Accept delivers the answer and narrows the parent; Discard leaves the parent as it was. An answer that would not narrow the parent arrives as is.
