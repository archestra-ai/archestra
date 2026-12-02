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
- **Background subagent label floor:** a background subagent (such as a delegated Agent Runtime run) answers its parent as spoken. In Enforce, a read that would lower trust or narrow audience below the parent's label is refused with no remedy plan. If the subagent must read such data, have the parent lower its floor right before delegating with [`execute_remedy_plan`](/docs/reference/archestra-mcp-server/guardrails#execute_remedy_plan) and a `label` such as `{trust: "suspicious"}`. In Observe, the read runs and is recorded, and the parent inherits the narrower label when the subagent answers.
