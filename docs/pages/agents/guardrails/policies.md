---
title: Managing the Policy
description: Change the Guardrails policy with the APPA Keeper, include batteries, and validate it
order: 1
beta: "Policy syntax and behavior may change as OpenAPPA evolves."
enterprise: "Guardrails"
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

You manage the policy by chatting with the APPA Keeper: change rules in plain words, add [batteries](#batteries) for your MCP servers, check the policy with [validations](#validating-the-policy), and fix what keeps agents [stuck](#yells).

<a id="change-the-policy"></a>

<span id="keep-a-policy-snapshot-for-new-sessions"></span>

## Changing the Policy

You change the policy by chatting with the APPA Keeper, the built-in agent that writes the rules for you. On **Overview**, click **Chat with APPA Keeper**, or pick one of the suggested questions next to it.

Ask it in plain words, for example:

- "Require a review before anything is posted to Slack."
- "After the agent reads a web page, block sending email outside the company."

To see your policy, open the **Policy** tab, or ask the APPA Keeper to explain it.

![The Policy tab showing two rules: reading Slack limits the audience to internal, and a new issue in the public acme/sdk repository needs a public audience](/docs/automated_screenshots/platform-openappa_policy.webp)

A change that cannot be applied never turns Guardrails off. The last working policy stays enforced, and the **Policy** tab shows why the change was refused.

## Batteries

Writing guardrail rules for every tool on a new MCP server takes time. A [battery](https://www.openappa.com/batteries) gives you a ready-made rule set for a server such as GitHub, Linear, or Google Workspace. Attach a battery, and Archestra protects that server's tools automatically.

On **Batteries**, inspect what a battery checks and read its source rules before attaching it to your servers. You can also ask the APPA Keeper in chat, such as "Cover my GitHub server with a battery." When [Git sync](/docs/agents/guardrails/git-sync) manages your policy, Archestra groups your battery changes into one pull request through the APPA Keeper.

![The GitHub battery dialog showing what the battery checks, source preview, server attachment, and credentials](/docs/automated_screenshots/agents-guardrails-policies_battery-dialog.webp)

Some batteries query an external API to make a decision, such as checking whether a GitHub repository is public. Assign an organization credential for those batteries on **Batteries**, or add one when the APPA Keeper asks in chat.

![The Batteries tab listing the batteries that ship with Archestra, with their status and servers](/docs/automated_screenshots/platform-openappa_batteries.webp)

<a id="validations"></a>

## Validating the Policy

A validation keeps one policy scenario checked over time, such as "refuse an email after the agent reads an untrusted page". The APPA Keeper runs your validations before every policy change, so a change that quietly weakens the policy shows up as a failed validation.

Validations are files on the **Policy** page, listed under **Validations** beside the policy they check. Open one to read its scenario with the result of its last run marked on each step.

![A validation open on the Policy page, with the result of its last run marked on each step](/docs/automated_screenshots/platform-openappa_validations.webp)

### Write a Validation

Click **New validation** in the Validations header. It opens a chat with the APPA Keeper: tell it the case, for example "check that the agent cannot email outside the company after it reads a web page". Review the scenario it proposes, and approve it.

For more details about validations, check the [OpenAPPA validation guide](https://www.openappa.com/validation).

### Run Validations

Click **Run all** to check every saved file, or **Run file** on an open validation to check that one. Every accepted policy change also runs them all.

A step that decided otherwise explains itself under its line, and the **Problems** panel under the editor lists every failure across files. The dots in a validation's header are its last runs: click one to see that run's result.

What to know:

- A run executes no tools, but asks the policy's annotators and models live, with your organization's credentials. So a run can spend model tokens.
- A run asks no person. A step that expects human review passes when the call offers it.

Required permissions:

- [`guardrailsPolicy:update`](/docs/reference/permissions#guardrailsPolicy:update) to run validations.

## Yells

When the agent can't achieve its task because of the policy, it reports the problem via a special yell tool call. The reports are listed in **Logs** under the **Guardrails** type, in one timeline with the Guardrails consults. Set **Record type** to **Yells** to see only the reports.

![The Guardrails log filtered to yells, listing three agent reports, with who reported each and when](/docs/automated_screenshots/platform-openappa_yells.webp)

Open a report and click **Investigate in chat**. The agent compares the report with the policy and the [validations](#validating-the-policy), and proposes a fix.

What to know:

- The Break the glass settings in **Settings → Guardrails** can let a blocked call through and record the yell for you. **Human approval** keeps the review by default. Set to **Waive in unattended sessions** (Agent Runtimes, Scheduled tasks, or any client sending `X-Archestra-Unattended: 1`; a remedy plan a workload runs counts too), a call that waits for a person runs, and a remedy plan that needs a person is approved for the agent. It can also be waived everywhere. **Other blocked calls**, set to **Waive the block**, releases soft refusals across calls, results, subagent returns, runtime exports, peer messages, and session admission. The first waiver turns Guardrails off for the session. Disabled or failed yell reporting does not prevent the waiver. An explicit `blocked` refusal cannot trigger a waiver. Once a soft refusal turns Guardrails off, subsequent operations bypass all policy checks, including explicit `blocked` marks. [`ARCHESTRA_OPENAPPA_HUMAN_APPROVAL_MODE`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_HUMAN_APPROVAL_MODE) and [`ARCHESTRA_OPENAPPA_SOFT_BLOCK_MODE`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_SOFT_BLOCK_MODE), while set, override these two settings, and the settings page shows them locked. OpenAPPA does not see a waived call: its result is not checked, and its labels and effects are skipped.
- **Yell tool**, set to **Record only**, keeps enforcement on after agent reports and human-approval waivers. **Other blocked calls**, set to **Waive the block**, always turns enforcement off for the session, regardless of the yell setting.
- Reports stay in your deployment unless you [enable external diagnostic forwarding](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_YELL_FORWARDING_ENABLED) to the shared OpenAPPA reporting service. To turn reports off, set [`ARCHESTRA_OPENAPPA_YELL_ENABLED=false`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_YELL_ENABLED).

Required permissions:

- [`guardrailsLog:read`](/docs/reference/permissions#guardrailsLog:read) to see your own sessions' yells and consults, and resolve those yells.
- [`guardrailsLog:admin`](/docs/reference/permissions#guardrailsLog:admin) to see and resolve every yell and consult in the organization. It does not open anyone's LLM or MCP logs, which stay under [`log:admin`](/docs/reference/permissions#log:admin).
