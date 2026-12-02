---
title: Git Sync
description: Keep the Guardrails policy in a GitHub or GitLab repository and review every change there
order: 2
beta: "Policy syntax and behavior may change as OpenAPPA evolves."
enterprise: "Guardrails"
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Editing security rules in a web UI works for one person, but teams need version history, review, and rollback. Git sync keeps your Guardrails policy (`appa.toml`) and [validation files](/docs/agents/guardrails/policies#validating-the-policy) in your own GitHub or GitLab repository. Sync runs both ways: merged Git changes apply here, and changes made in Archestra open a pull request instead of saving directly.

<span id="set-up-git-sync"></span><span id="github"></span><span id="gitlab"></span><span id="when-merged-changes-apply"></span><span id="repository-checks"></span><span id="repository-files"></span><span id="validations-in-git"></span>

## Connecting a Repository

Connect a GitHub or GitLab repository (cloud or self-hosted) under **Settings → Guardrails**. Setup requires [`organizationSettings:update`](/docs/reference/permissions#organizationSettings:update), plus [`credential:read`](/docs/reference/permissions#credential:read) or [`credential:create`](/docs/reference/permissions#credential:create) for the Git credential.

- **GitHub** connects through a GitHub App with read and write access to Contents, Pull requests, Checks, and Workflows on the policy repository.
- **GitLab** connects through an access token with the `api` scope.

Archestra carries your existing policy, included files, and validations into a new or existing repository without losing data. If the repository already holds a policy, Archestra proposes your current policy in a pull request and keeps it active until you merge. Merged changes apply on your sync schedule (every 15 minutes by default) or immediately when Archestra detects a merged pull request.

Archestra keeps the repository's validation workflow current through pull requests. Never store secrets in Git: a policy containing `[credentials]` fails to sync, so assign tokens on [**Batteries**](/docs/agents/guardrails/policies#batteries) instead.

## MCP Guardrails Self-Service

Security teams become a bottleneck when every MCP server owner needs them to edit `appa.toml`. Self-service lets anyone who can edit an MCP server manage that server's rules and batteries through pull requests, without Guardrails write permissions.

Each server keeps its rules in a separate file under `mcp/`, and servers with the same tool prefix share one file. Enable self-service in Git sync settings under **Settings → Guardrails**, or set [`ARCHESTRA_OPENAPPA_SELF_SERVICE`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_SELF_SERVICE) for the whole deployment.

### Server Batteries

With self-service enabled, server editors can attach or detach built-in [batteries](/docs/agents/guardrails/policies#batteries) for their own servers. Request battery changes through the APPA Keeper, or manage them on **Batteries** with [`guardrailsPolicy:read`](/docs/reference/permissions#guardrailsPolicy:read).

Archestra groups changes across multiple servers into one pull request that updates only their battery entries in `appa.toml`. Organization-wide batteries apply to every tool call in your organization and still require [`guardrailsPolicy:update`](/docs/reference/permissions#guardrailsPolicy:update).

### The Check and the Ruleset

Archestra posts a status check (`Check OpenAPPA Guardrails` by default) on every pull request in a GitHub App repository. Rename it with [`ARCHESTRA_OPENAPPA_POLICY_CHECK_NAME`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_POLICY_CHECK_NAME). The check confirms that the policy is valid. With self-service enabled, it also confirms that the author can edit every server in the pull request.

Import the branch ruleset from Git sync settings into GitHub so pull requests merge only after the check passes. Remove that branch rule before moving or disconnecting Git sync.

## Auto-merge

Storing your policy in Git gives you version history and automated checks, but manually merging every pull request slows teams down. With auto-merge enabled, the GitHub App merges each approved pull request as soon as all repository checks pass. Git sync then applies the updated policy automatically.

Auto-merge covers every pull request Archestra opens for policy changes: APPA Keeper policy and validation updates, plus MCP server rules and batteries. Pull requests that people open directly on GitHub still require your repository's normal review.

Most approved pull requests merge and apply within a minute, and the APPA Keeper tracks each one in chat. Merge conflicts and draft pull requests wait until someone resolves them on GitHub.

Auto-merge requires a repository connected through a GitHub App. Enable auto-merge in Git sync settings under **Settings → Guardrails**, or set [`ARCHESTRA_OPENAPPA_SELF_SERVICE_AUTO_MERGE`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_SELF_SERVICE_AUTO_MERGE) to enforce it across your deployment.
