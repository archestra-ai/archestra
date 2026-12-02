---
title: Managing the Policy
description: Change the Guardrails policy with the APPA Keeper, include batteries, and validate it
order: 1
beta: "Policy syntax and behavior may change as OpenAPPA evolves."
enterprise: "Guardrails"
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Writing and maintaining guardrail rules by hand gets messy as your tools grow. In Archestra, you manage the policy by talking to the APPA Keeper. Describe rules in plain English, attach ready-made [batteries](#batteries), test them with [validations](#validating-the-policy), and fix blocks when agents get [stuck](#yells).

![The Policy workspace showing policy rules, included batteries, and passing validations](/docs/automated_screenshots/platform-openappa_policy.webp)

<a id="change-the-policy"></a>
<span id="keep-a-policy-snapshot-for-new-sessions"></span>

## Changing the Policy

Describe what to allow or block in plain English, such as "Require approval before posting to Slack." The APPA Keeper drafts the rules and asks for your approval before saving.

An invalid change never turns Guardrails off. Archestra keeps enforcing the last working policy and explains why the new change failed.

## Batteries

Writing rules for every tool on a new MCP server takes time. A [battery](https://www.openappa.com/batteries) gives you a ready-made rule set for a server such as GitHub, Linear, or Google Workspace. Attach a battery, and Archestra protects that server's tools automatically.

Inspect what a battery checks and read its source rules on **Batteries**, or ask the APPA Keeper in chat. When [Git sync](/docs/agents/guardrails/git-sync) manages your policy, Archestra groups your battery changes into one pull request through the APPA Keeper.

Some batteries query an external API at decision time, such as checking whether a GitHub repository is public. Assign an organization credential on **Batteries**, or add one when the APPA Keeper asks in chat.

<a id="validations"></a>

## Validating the Policy

A policy edit can quietly weaken an older rule. A validation tests one concrete scenario, such as blocking external email after reading an untrusted page, every time the policy changes.

Ask the APPA Keeper to write a scenario, or run `.appa` files directly on **Policy** (requires [`guardrailsPolicy:update`](/docs/reference/permissions#guardrailsPolicy:update)). Validations never run real tools and never wait on a human, though they call your configured annotator models. See the [OpenAPPA validation guide](https://www.openappa.com/validation) for scenario syntax.

## Yells

When Guardrails block an agent from finishing a task, the agent files a yell report explaining what stopped it. Inspect reports under **Logs → Guardrails**, or open one with the APPA Keeper to propose a policy fix. Viewing and resolving your own yells requires [`guardrailsLog:read`](/docs/reference/permissions#guardrailsLog:read). Seeing every yell across the organization requires [`guardrailsLog:admin`](/docs/reference/permissions#guardrailsLog:admin).

For emergencies or unattended workloads, **Break the glass** in **Settings → Guardrails** can waive approvals or soft blocks and log the yell instead. Waiving **Human approval** in unattended sessions lets Agent Runtimes, scheduled tasks, and `X-Archestra-Unattended: 1` clients continue without human review. Waiving **Other blocked calls** disables Guardrails for the rest of that session.

Override break-the-glass settings globally with [`ARCHESTRA_OPENAPPA_HUMAN_APPROVAL_MODE`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_HUMAN_APPROVAL_MODE) and [`ARCHESTRA_OPENAPPA_SOFT_BLOCK_MODE`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_SOFT_BLOCK_MODE). Control yell reporting and diagnostic forwarding with [`ARCHESTRA_OPENAPPA_YELL_ENABLED`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_YELL_ENABLED) and [`ARCHESTRA_OPENAPPA_YELL_FORWARDING_ENABLED`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_YELL_FORWARDING_ENABLED).
