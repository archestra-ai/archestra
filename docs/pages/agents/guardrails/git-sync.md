---
title: Git Sync
description: Keep your Guardrails policy in GitHub or GitLab so every change goes through review, checks, and version history
order: 2
beta: "Policy syntax and behavior may change as OpenAPPA evolves."
enterprise: "Guardrails"
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

When one person sets up Guardrails for a small team, editing the policy directly inside Archestra works fine. You chat with the APPA Keeper, change a rule, and it takes effect right away.

That breaks down once a policy guards real production tools across a company. One hasty rule change can lock every engineer out of Slack and GitHub, or quietly poke a hole in your data boundary. Most teams try one of two fixes: lock the policy behind a single security engineer, who immediately becomes a bottleneck for every new MCP server, or let more people edit it live and hope nobody makes a mistake. Neither scales once several teams rely on agents.

Git sync moves your Guardrails policy into a GitHub or GitLab repository you own, so every change becomes a pull request (or a merge request on GitLab). Sync runs both ways: merge a change in Git and Archestra applies it automatically; ask the APPA Keeper to change a rule in Archestra and it opens a pull request instead of editing production live.

Your [validations](/docs/agents/guardrails/policies#validating-the-policy) live in the same repository beside the policy, so every change is tested against the scenarios you care about before it lands. Archestra also keeps the repository's helper files (the validation workflow, Dependabot config, and template READMEs) up to date as Archestra upgrades, without ever touching your rules.

![Git sync connected to a GitHub repository in Guardrails settings, with auto-merge and MCP Guardrails Self-Service enabled](/docs/automated_screenshots/agents-guardrails-git-sync_settings.webp)

## How Changes Move Between Archestra and Git

Whenever someone asks the APPA Keeper to update rules, the Keeper shows the exact diff in chat first. Archestra opens the pull request only after the person approves that diff, whether auto-merge is on or off. From there, the Keeper tracks the pull request in chat and reports when the change goes live or what is holding it up.

On GitHub, Archestra connects through a dedicated GitHub App installed only on the policy repository. Archestra reads the App's permissions directly from GitHub whenever the sync status loads and after every sync, so if someone removes a required permission on GitHub, Archestra catches it on the next sync and flags what is missing. On GitLab (gitlab.com or self-managed), Archestra connects with a token scoped to `api`.

Once a pull request merges, Archestra pulls the new commit on its schedule (every 15 minutes by default) and immediately whenever an Archestra-driven change merges. Conversations already running finish with the policy they started on, and new sessions pick up the updated policy. Secrets never live in the repository: API keys stay bound inside Archestra on the [Batteries](/docs/agents/guardrails/policies#batteries) side, and a policy containing a `[credentials]` block is refused on sync.

## MCP Guardrails Self-Service

Even with pull requests, a central security team cannot know the details of every MCP server in the organization. The team running the Linear or Jira server knows which tools only read data and which ones change production state.

With MCP Guardrails Self-Service turned on, anyone permitted to edit an MCP server can manage its Guardrails rules without needing access to the central policy or a Guardrails permission. Each server gets its own rules file in the repository (under `mcp/` by default), and Archestra proposes the `include` line in `appa.toml` for you:

```toml
include = [
  "batteries/archestra/appa.toml",
  "mcp/*.toml",
]
```

Turning self-service on automatically shares the APPA Keeper with everyone in the organization for use, so server owners can start right away. If you prefer only certain people or teams to have the Keeper, remove that organization-wide share on the agent; Archestra keeps your choice and only restores the organization share if you turn self-service off and back on.

Because OpenAPPA matches rules by tool name, MCP servers that share a tool prefix share one rules file, including two environments that carry a server with the same name. Changing a shared file requires edit access to every team- or organization-shared server with that prefix, and members' personal copies of those servers follow the same file. Server editors can also attach or detach bundled [batteries](/docs/agents/guardrails/policies#batteries) for the servers they own, while organization-wide batteries still require policy update permission.

### The Check and the Ruleset

Letting multiple teams open pull requests against one policy repository only works if nobody can silently change another team's rules.

Archestra posts a status check (`Check OpenAPPA Guardrails`) on every pull request in a GitHub App repository. It checks that the resulting policy is valid for your deployment, and with self-service on, it also fails if the person who requested the change does not have permission to edit every MCP server the pull request touches.

You pair that check with a GitHub branch ruleset that requires it before merge. Because you import the ruleset into GitHub yourself, the GitHub App never needs repository administration privileges; Archestra simply reads the branch rules to verify protection is active. Turning self-service off leaves the ruleset in place so normal policy pull requests keep getting checked, and Archestra asks you to remove the rule before disconnecting or moving the repository.

### Auto-merge

Most teams do not want every policy or MCP server rule change waiting on a manual click in GitHub. With auto-merge enabled (on by default for new GitHub App connections), the GitHub App merges pull requests opened from Archestra as soon as every required check passes, usually within a minute, and Git sync applies the commit right after.

People stay in the loop either way: the APPA Keeper still shows the diff in chat and waits for approval before opening the pull request. Auto-merge applies only to Guardrails pull requests opened from Archestra (policy and validation changes, plus MCP server rules and batteries), so pull requests people open directly on GitHub keep your repository's normal review. A merge conflict or draft state holds the pull request until someone resolves it on GitHub.
