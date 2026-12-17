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

A [battery](https://www.openappa.com/batteries) is a ready-made set of rules for one MCP server, such as GitHub, Linear, or Google Workspace. Include one, and that server's tools are covered without writing rules.

Ask the APPA Keeper, for example "Cover my GitHub server with a battery". It proposes the batteries that fit your MCP servers, and you approve the change.

Some batteries call an API to decide, for example to check if a repository is public. Such a battery needs a token: the APPA Keeper asks you to set one up in the chat. You can also add it on the **Batteries** tab: open the battery and set its token under **Credentials**.

![The Batteries tab listing the batteries that ship with Archestra, with their status and servers](/docs/automated_screenshots/platform-openappa_batteries.webp)

### A Battery for One Environment

A battery you include this way works for the whole organization, with one token. Sometimes one [environment](/docs/admin/environments) needs its own: a staging environment that talks to another GitHub organization, or a team that set up its own server and wants to check it with its own token.

On the **Batteries** tab, pick the environment, open the battery, and choose that environment's own connection. Then choose the credential and attach the environment's server. The battery is written in that environment's own policy, and only its servers use the credential. The organization's policy and token stay as they are.

What to know:

- An environment without its own connection follows the organization's, if the organization includes the battery.
- An own connection changes nothing until its credential is set. Until then the environment works as it did before.
- When you move a server to another environment, the battery goes with it and the credential stays. The environment it moves to keeps the connection it has. You can ask the move to bring the credential along, if you may use it.
- Only the batteries that ship with Archestra can be connected this way.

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

- Reports stay in your deployment unless you [enable external diagnostic forwarding](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_YELL_FORWARDING_ENABLED) to the shared OpenAPPA reporting service. To turn reports off, set [`ARCHESTRA_OPENAPPA_YELL_ENABLED=false`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_YELL_ENABLED).

Required permissions:

- [`guardrailsLog:read`](/docs/reference/permissions#guardrailsLog:read) to see your own sessions' yells and consults, and resolve those yells.
- [`guardrailsLog:admin`](/docs/reference/permissions#guardrailsLog:admin) to see and resolve every yell and consult in the organization. It does not open anyone's LLM or MCP logs, which stay under [`log:admin`](/docs/reference/permissions#log:admin).
