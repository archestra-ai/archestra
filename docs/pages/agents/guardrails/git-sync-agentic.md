<span id="set-up-git-sync"></span>
<span id="github"></span>
<span id="gitlab"></span>
<span id="when-merged-changes-apply"></span>
<span id="repository-checks"></span>
<span id="repository-files"></span>
<span id="validations-in-git"></span>

## Setup and Connections

Git sync is configured in **Settings → Guardrails** (and linked from the chat banner after the APPA Keeper saves a first policy). While setup is incomplete - for example, waiting on a GitHub App permission, an open setup pull request, or a branch ruleset - the card and Guardrails pages show a **Finish setup** notice with a step per remaining item.

### GitHub Connection

- Supports github.com and GitHub Enterprise Server via a GitHub App installed on the policy repository only.
- A fresh repository can be created from the [OpenAPPA template](https://github.com/archestra-ai/openappa-config). On GitHub Enterprise Server, create an empty private repository and setup populates the OpenAPPA files.
- Required GitHub App permissions: **Read & write** on Contents, Pull requests, Checks, and Workflows. Archestra checks the App's granted and requested permissions on GitHub ([`GET /api/openappa/github-sync/app-permissions`](/docs/reference/api/agents#tag/openappa/GET/api/openappa/github-sync/app-permissions)) whenever the status loads and after every sync. A permission removed on GitHub appears in the notice after the next sync.
- Defaults: branch from repository default, policy file `appa.toml`, validations folder `traces`, self-service folder `mcp`, sync interval every 15 minutes (options: 5 minutes, 15 minutes, hourly, daily).
- If branch rules block the initial commit, setup opens a pull request and keeps the current policy active until that pull request merges.

### GitLab Connection

- Supports gitlab.com and self-managed GitLab via an access token with the `api` scope ([Private Repositories](/docs/agents/skills/importing#private-repositories)).
- Can create a new private project in a group or personal namespace, or connect an existing project.
- If GitLab rejects the first commit to a protected branch, use a token with the Maintainer role or allow the initial push.
- Self-service policy checks and auto-merge require a GitHub App source; GitLab and PAT sources do not post the check or auto-merge.

## Sync Triggers

Beyond the configured schedule (5 minutes, 15 minutes, hourly, or daily) and manual **Sync now**, Git sync pulls immediately when:

- a Git sync or self-service setting is saved;
- **Edit** or **Finish setup** is opened, or a Git sync wizard is closed with **Done**;
- the APPA Keeper sees that a pull request it opened for a policy, validation, or MCP server rules change has merged;
- the GitHub App auto-merges a Guardrails pull request;
- Guardrails enforcement is turned back on.

## Repository Checks and Helper Files

Before connecting, Archestra inspects the target repository and carries over the current policy file, included repository files (such as MCP server files), and validations:

- **OpenAPPA template or empty repository/project:** copies the current policy and included files directly. A private repository still holding the template's example `appa.toml` counts as a template copy.
- **Existing `appa.toml`:** opens a pull request (or merge request on GitLab) proposing the current policy and included files; the active policy stays enforced until merged.
- **Missing `appa.toml`:** choose another repository or set a custom policy path.
- **No access:** update repository access on the GitHub App installation or GitLab token.

On every sync when the policy is `appa.toml` at the repository root and validations are in `traces/`, Archestra compares the repository's validation workflow, Dependabot config, and template READMEs against the current Archestra version and opens or updates a pull request if any drifted. Without the GitHub App Workflows permission, the pull request carries the other files and adds the workflow file on the next sync once granted. The standalone `appa` CLI in the workflow skips replay when Archestra composes a policy with bundled batteries, relying on Archestra's own policy check instead.

## Validations, Permissions, and Environment Variables

With Git sync active, validation files load from the same commit as the policy; edits made in Archestra stay drafts until committed to the repository. Validation failures do not block merges unless configured in repository CI.

Required permissions:

- [`organizationSettings:update`](/docs/reference/permissions#organizationSettings:update) to configure Git sync and self-service.
- [`credential:read`](/docs/reference/permissions#credential:read) to select a saved GitHub App or GitLab token.
- [`credential:create`](/docs/reference/permissions#credential:create) to create a GitHub App or save a GitLab token.
- [`guardrailsPolicy:read`](/docs/reference/permissions#guardrailsPolicy:read) to use the **Batteries** tab for server battery changes.
- [`guardrailsPolicy:update`](/docs/reference/permissions#guardrailsPolicy:update) to attach or detach organization-wide batteries.
- Per-server self-service edits require edit access to the MCP server and use access to the APPA Keeper agent ([Granular Access Control](/docs/admin/access-control#granular-access-control)), with no Guardrails policy permission. When only personal copies carry a tool prefix, changing their shared file requires edit access to each copy.

Self-service include and auto-merge edge cases:

- When `appa.toml` lacks `<folder>/*.toml`, the next sync opens a pull request to add it (or appends it to an unmerged setup pull request). If someone closes that pull request without merging, later syncs do not recreate it automatically; **Finish setup** can open a new one.
- Auto-merge is a GitHub App repository setting that starts enabled on new setups (and works with self-service on or off); turning self-service on later leaves the repository's auto-merge setting as-is. If GitHub refuses a merge for a reason other than a conflict or draft, the App retries after 1 minute and then every 15 minutes. If the branch ruleset requires the check from a different GitHub App, **Finish setup** shows the fix and the App merges within a minute once fixed.

Environment variables (override saved UI settings while set):

- [`ARCHESTRA_OPENAPPA_SELF_SERVICE`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_SELF_SERVICE): enables or disables MCP Guardrails Self-Service for the deployment.
- [`ARCHESTRA_OPENAPPA_POLICY_CHECK_NAME`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_POLICY_CHECK_NAME): customizes the GitHub status check name (default: `Check OpenAPPA Guardrails`).
- [`ARCHESTRA_OPENAPPA_SELF_SERVICE_AUTO_MERGE`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_SELF_SERVICE_AUTO_MERGE): enables or disables auto-merge for Guardrails pull requests across the deployment.
