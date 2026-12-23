---
title: Git Sync
description: Keep the Guardrails policy in a GitHub or GitLab repository and review every change there
order: 2
beta: "Policy syntax and behavior may change as OpenAPPA evolves."
enterprise: "Guardrails"
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

![Git sync connected to a GitHub repository in Guardrails settings, with auto-merge and MCP Guardrails Self-Service enabled](/docs/automated_screenshots/agents-guardrails-git-sync_settings.webp)

# Git Sync

Git sync stores your Guardrails policy (`appa.toml`) and [validations](/docs/agents/guardrails/policies#validating-the-policy) (`traces/`) in a GitHub or GitLab repository you own, so every policy change goes through a pull request enabling proper GitOps flow. Configure and monitor it under **Settings → Guardrails** in the **Git sync** card.

## How Sync Works

Sync runs both ways between Archestra and your repository:

- **Archestra to Git:** when someone asks the APPA Keeper to change rules or validations, the Keeper gives the diff for user review in chat and opens a pull request. The Keeper then tracks the pull request status in chat. If auto-merge is enabled the pull request is merged by Keeper as soon as user approves the diff and all validation checks pass on the pull request.
- **Git to Archestra:** merged changes apply on the configured schedule (every 15 minutes by default) or can be synced manually in settings.

## Required Permissions

- **GitHub App:** **Read & write** on Contents, Pull requests, Checks, and Workflows, installed on the policy repository only.
- **GitLab token:** access token with the `api` scope ([Private Repositories](/docs/agents/skills/importing#private-repositories)), with push access to the target branch.

## Custom Batteries

[Your own batteries](/docs/agents/guardrails/policies#your-own-batteries) live in the `batteries/` folder of the policy repository, one folder for each battery:

```text
appa.toml
batteries/
  helpdesk/
    appa-package.toml
    appa.toml
    who_can_read.py
traces/
```

Open a pull request with the folder. Archestra checks the battery together with the rest of the policy, and says in the pull request what is wrong, if anything. Merge it, and the battery is active after the next sync. The merge is the approval, so protect the branch if a second person must review the scripts.

`appa.toml` includes all the folders with one line. Archestra adds it when you connect a new repository. In a repository that you connected earlier, add it to the `include` list yourself:

```toml
include = [
  # The entries you have stay here.
  "batteries/*/appa.toml",
]
```

## MCP Guardrails Self-Service

Self-service lets MCP server editors manage rules for their own servers through APPA Keeper chat without access to the rest of the policy or GitHub even. Each server gets a rules file under `mcp/` by default, included via `mcp/*.toml` in `appa.toml`.

### Auto-merge

Auto-merge lets the GitHub App merge pull requests opened from APPA Keeper once the author approves the diff in chat and all required pull request checks pass, without granting MCP owners write access to the policy repository.
