---
title: Git Sync
description: Keep your Guardrails policy in GitHub or GitLab so every change goes through review and checks
order: 2
beta: "Policy syntax and behavior may change as OpenAPPA evolves."
enterprise: "Guardrails"
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

![Git sync connected to a GitHub repository in Guardrails settings, with auto-merge and MCP Guardrails Self-Service enabled](/docs/automated_screenshots/agents-guardrails-git-sync_settings.webp)

# Git Sync

Editing a Guardrails policy directly inside Archestra works when one person runs a small setup. Once real teams depend on agents in production, live edits break down: one bad rule can lock everyone out of their tools or quietly open a data leak. Locking everything behind one security engineer creates a bottleneck instead.

## Two-Way Sync with Pull Requests

Git sync moves your Guardrails policy and its [validations](/docs/agents/guardrails/policies#validating-the-policy) into a GitHub or GitLab repository you own. Sync runs both ways: merge a pull request in Git and Archestra applies it automatically; ask the APPA Keeper for a change in Archestra and it shows you the diff, waits for your approval, and opens a pull request instead of editing production live.

## MCP Guardrails Self-Service

A central security team cannot know every MCP server's tools. With self-service on, anyone who can edit an MCP server manages its rules in its own file under `mcp/`, without touching the rest of the policy. Turning self-service on automatically shares the APPA Keeper with your organization so server owners can start right away, and you can narrow who gets it at any time.

### The Check and the Ruleset

On GitHub, Archestra connects through a GitHub App installed only on the policy repository and posts a `Check OpenAPPA Guardrails` check on every pull request. It confirms the policy is valid and that the requester has permission to edit every MCP server the change touches. Pair it with a branch ruleset requiring that check so unverified changes cannot merge. Archestra also checks the App's permissions on GitHub on every sync and flags anything missing.

### Auto-merge

With auto-merge on (the default for new GitHub App setups), the GitHub App merges pull requests opened from Archestra as soon as checks pass, so MCP owners never need write access to the policy repository. The APPA Keeper still asks for your approval on the diff in chat first, and pull requests opened directly on GitHub keep your normal human review.
