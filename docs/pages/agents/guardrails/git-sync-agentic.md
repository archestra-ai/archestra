<span id="set-up-git-sync"></span>
<span id="github"></span>
<span id="gitlab"></span>
<span id="when-merged-changes-apply"></span>
<span id="repository-checks"></span>
<span id="repository-files"></span>
<span id="validations-in-git"></span>

## Connection and Sync Details

- **GitHub (github.com or GitHub Enterprise Server):** connects via a GitHub App installed on the policy repository only, with **Read & write** on Contents, Pull requests, Checks, and Workflows. Archestra checks the App's granted and requested permissions via [`GET /api/openappa/github-sync/app-permissions`](/docs/reference/api/agents#tag/openappa/GET/api/openappa/github-sync/app-permissions) on status load and after every sync; a permission removed on GitHub shows in the **Finish setup** notice after the next sync.
- **GitLab (gitlab.com or self-managed):** connects via an access token with the `api` scope ([Private Repositories](/docs/agents/skills/importing#private-repositories)). Policy checks, self-service, and auto-merge require a GitHub App source.
- **Defaults:** policy file `appa.toml`, validations folder `traces`, self-service folder `mcp`, sync schedule every 15 minutes (options: 5 minutes, 15 minutes, hourly, daily). Sync also pulls immediately when settings are saved, a wizard closes, an Archestra-opened pull request merges, or enforcement turns back on.
- **Repository files:** when the policy is `appa.toml` at the root and validations live in `traces/`, Archestra keeps the validation workflow, Dependabot config, and READMEs from the [OpenAPPA template](https://github.com/archestra-ai/openappa-config) current via pull requests without touching your policy.
- **Secrets and running sessions:** never store `[credentials]` in Git; bind keys on the [Batteries](/docs/agents/guardrails/policies#batteries) tab instead. Conversations already running keep the policy they started with.

## Self-Service and Auto-merge Rules

- **Keeper sharing:** turning self-service on grants organization-wide read/use access on the APPA Keeper agent once. Removing that share stays removed until self-service is turned off and back on.
- **Shared tool prefixes:** MCP servers sharing a tool prefix (including same-named servers across environments) share one rules file under `mcp/`. Editing it requires edit access to every team- or organization-shared server with that prefix (or every personal copy when only personal copies exist). Server editors can also attach or detach bundled [batteries](/docs/agents/guardrails/policies#batteries) for their servers.
- **Ruleset and auto-merge:** you import the branch ruleset yourself so the GitHub App needs no Administration permission. Turning self-service off leaves the ruleset active; remove the rule before disconnecting or moving the repository. Auto-merge is a repository-level GitHub App setting (enabled by default on new setups, unchanged when enabling self-service later) that merges Archestra-opened pull requests once checks pass (retrying after 1 minute, then every 15 minutes; conflicts and drafts wait on GitHub).

## Permissions and Environment Variables

Required permissions:

- [`organizationSettings:update`](/docs/reference/permissions#organizationSettings:update) to configure Git sync and self-service.
- [`credential:read`](/docs/reference/permissions#credential:read) / [`credential:create`](/docs/reference/permissions#credential:create) to select or create a GitHub App or GitLab token.
- [`guardrailsPolicy:read`](/docs/reference/permissions#guardrailsPolicy:read) to manage server batteries on the **Batteries** tab; [`guardrailsPolicy:update`](/docs/reference/permissions#guardrailsPolicy:update) for organization-wide batteries.
- Per-server self-service edits require edit access to the MCP server and use access to the APPA Keeper ([Granular Access Control](/docs/admin/access-control#granular-access-control)).

Environment variables (override UI settings while set):

- [`ARCHESTRA_OPENAPPA_SELF_SERVICE`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_SELF_SERVICE)
- [`ARCHESTRA_OPENAPPA_POLICY_CHECK_NAME`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_POLICY_CHECK_NAME)
- [`ARCHESTRA_OPENAPPA_SELF_SERVICE_AUTO_MERGE`](/docs/admin/deployment/configuration#ARCHESTRA_OPENAPPA_SELF_SERVICE_AUTO_MERGE)
