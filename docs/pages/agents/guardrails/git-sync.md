---
title: Git Sync
description: Keep your Guardrails policy in GitHub or GitLab so every change goes through review, checks, and version history
order: 2
beta: "Policy syntax and behavior may change as OpenAPPA evolves."
enterprise: "Guardrails"
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

![Git sync connected to a GitHub repository in Guardrails settings, with auto-merge and MCP Guardrails Self-Service enabled](/docs/automated_screenshots/agents-guardrails-git-sync_settings.webp)

# Git Sync

Git sync stores your Guardrails policy (`appa.toml`) and [validations](/docs/agents/guardrails/policies#validating-the-policy) (`traces/`) in a GitHub or GitLab repository you own, so every policy change goes through a pull request instead of editing production live. Configure and monitor it under **Settings → Guardrails** in the **Git sync** card.

## Recommended Setup

Connect a private GitHub repository using a dedicated **GitHub App** installed on that repository only, with **MCP Guardrails Self-Service**, **Auto-merge**, and the branch ruleset enabled.

- **Least privilege:** the App is scoped to one repository with no personal user token and no repository Administration permission (you import the branch ruleset yourself).
- **Automated safety checks:** only a GitHub App can post Archestra's policy check and auto-merge verified pull requests. GitLab tokens and personal access tokens sync the policy but do not support the status check, self-service enforcement, or auto-merge.
- **No central bottleneck:** MCP server owners can update rules for their own servers without needing write access to the policy repository.

## How Sync Works

Sync runs both ways between Archestra and your repository:

- **Archestra to Git:** when someone asks the APPA Keeper to change rules or validations, the Keeper previews the diff in chat and opens a pull request (or merge request on GitLab) only after the person approves it there, whether auto-merge is on or off. The Keeper then tracks the pull request in chat until it applies or reports what blocks it.
- **Git to Archestra:** merged changes apply on the configured schedule (every 15 minutes by default; configurable to 5 minutes, 15 minutes, hourly, or daily) and immediately after an Archestra-opened pull request merges, a setting is saved, or a manual **Sync now** runs.
- **Running sessions and secrets:** conversations already running keep the policy they started with; new sessions pick up the updated commit. Never commit `[credentials]` to Git (sync rejects policies containing credentials); bind keys on the [Batteries](/docs/agents/guardrails/policies#batteries) tab instead.
- **Repository helper files:** when `appa.toml` sits at the root and validations live in `traces/`, Archestra keeps the validation workflow, Dependabot config, and READMEs from the [OpenAPPA template](https://github.com/archestra-ai/openappa-config) up to date via pull requests without modifying your rules.
- **App permission monitoring:** Archestra reads the GitHub App's granted and requested permissions from GitHub when the card loads and after every sync, so any permission removed on GitHub is flagged after the next sync.

## Required Permissions

**Git host permissions:**

- **GitHub App:** **Read & write** on Contents, Pull requests, Checks, and Workflows, installed on the policy repository only. Works on github.com and GitHub Enterprise Server.
- **GitLab token:** access token with the `api` scope ([Private Repositories](/docs/agents/skills/importing#private-repositories)) on gitlab.com or self-managed GitLab, with push access to the target branch.

**Archestra RBAC permissions:**

- [`organizationSettings:update`](/docs/reference/permissions#organizationSettings:update) to set up, edit, or stop Git sync and self-service.
- [`credential:read`](/docs/reference/permissions#credential:read) to use a saved GitHub App or GitLab token; [`credential:create`](/docs/reference/permissions#credential:create) to create or save one.
- [`guardrailsPolicy:read`](/docs/reference/permissions#guardrailsPolicy:read) to manage per-server batteries on the **Batteries** tab; [`guardrailsPolicy:update`](/docs/reference/permissions#guardrailsPolicy:update) for organization-wide batteries.
- Per-server self-service edits require edit access to the MCP server and use access to the APPA Keeper ([Granular Access Control](/docs/admin/access-control#granular-access-control)) - no Guardrails policy permission.

## MCP Guardrails Self-Service

Self-service lets MCP server editors manage rules for their own servers without access to the rest of the policy. Each server gets a rules file under `mcp/` by default, included via `mcp/*.toml` in `appa.toml` (Archestra proposes that include line in a pull request if it is missing).

- **Keeper sharing:** turning self-service on shares the APPA Keeper with everyone in the organization for use so server owners can start immediately. Removing that organization share on the agent narrows who gets the Keeper, and it stays removed unless self-service is turned off and back on.
- **Shared tool prefixes:** servers whose tools share a prefix (including same-named servers in different environments) share one rules file. Changing it requires edit access to every team- or organization-shared server with that prefix, or every personal copy when only personal copies exist.
- **Deployment override:** [`ARCHESTRA_OPENAPPA_SELF_SERVICE`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_SELF_SERVICE) enforces self-service on or off across the deployment.

### The Check and the Ruleset

- **The check:** Archestra posts `Check OpenAPPA Guardrails` (configurable via [`ARCHESTRA_OPENAPPA_POLICY_CHECK_NAME`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_POLICY_CHECK_NAME)) on every pull request. It fails if the policy is invalid for the deployment or, with self-service on, if the requester lacks edit access to any MCP server the pull request touches.
- **The ruleset:** import the branch ruleset into GitHub to require that check before merge. Archestra reads the branch rules to verify protection without writing repository settings. Turning self-service off leaves the ruleset in place so pull requests stay checked; remove the rule before disconnecting or moving the repository.

### Auto-merge

Auto-merge lets the GitHub App merge pull requests opened from Archestra once all required checks pass, usually within a minute, without granting MCP owners write access to the policy repository. It starts enabled on new GitHub App setups (with self-service on or off; enabling self-service later leaves the existing auto-merge setting unchanged).

- **Scope:** covers Guardrails pull requests opened from Archestra (policy, validations, MCP server rules, and batteries). Pull requests opened directly on GitHub keep your repository's normal human review.
- **Human approval still comes first:** the APPA Keeper always asks you to approve the diff in chat before opening the pull request.
- **Blocked merges:** conflicts or draft pull requests wait for resolution on GitHub; other merge refusals retry after 1 minute and then every 15 minutes.
- **Deployment override:** [`ARCHESTRA_OPENAPPA_SELF_SERVICE_AUTO_MERGE`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_SELF_SERVICE_AUTO_MERGE) sets auto-merge for the whole deployment.
