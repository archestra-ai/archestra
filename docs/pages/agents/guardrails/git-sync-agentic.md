<span id="set-up-git-sync"></span>
<span id="github"></span>
<span id="gitlab"></span>
<span id="when-merged-changes-apply"></span>
<span id="repository-checks"></span>
<span id="repository-files"></span>
<span id="validations-in-git"></span>

## Operational Reference

- **App permissions API:** [`GET /api/openappa/github-sync/app-permissions`](/docs/reference/api/agents#tag/openappa/GET/api/openappa/github-sync/app-permissions) reports the GitHub App's granted and requested permissions (`contents`, `pull_requests`, `checks`, `workflows`). Missing permissions or pending pull requests surface in the **Finish setup** notice on the Git sync card and Guardrails pages.
- **Initial repository states:** an empty repository or untouched [OpenAPPA template](https://github.com/archestra-ai/openappa-config) receives your current policy, included files, and validations directly (or via a setup pull request if branch rules block direct pushes on GitHub; on GitLab, allow the initial push or use a Maintainer token). A repository that already holds `appa.toml` receives your current policy as a pull request (or merge request on GitLab), and the active policy stays enforced until merged.
- **Immediate sync triggers:** in addition to the schedule and **Sync now**, sync runs immediately when settings are saved, **Edit** or **Finish setup** opens, a wizard closes with **Done**, an Archestra-opened pull request merges, or Guardrails enforcement turns back on.
- **Custom battery folders:** a folder in `batteries/` counts as a battery when it holds `appa.toml` or `appa-package.toml`, and it must have the battery's name. Hidden files and Python caches are left out. The check refuses a submodule or symbolic link in a battery's place, a battery that claims the tools of a battery OpenAPPA ships, and two batteries that claim the same tools. One repository holds at most 64 batteries with 64 text files each, and 1,000 files and 8 MiB together.
- **Custom batteries include:** `appa.toml` loads the battery folders through `"batteries/*/appa.toml"` in its `include` list. Archestra adds this line when you connect a repository. If you enabled Git sync before custom batteries were supported, add it yourself, or the batteries do not load.
- **Batteries at setup:** when you connect a repository that already holds battery folders your current policy does not have, the first pull request removes them and names them. Restore a folder on that branch to keep it.
- **Self-service include PR:** if someone closes the pull request that adds `mcp/*.toml` without merging, later syncs do not recreate it automatically; **Finish setup** can open a new one.
- **Standalone workflow vs. Archestra check:** the standalone `appa` CLI in the validation workflow skips replay when Archestra composes a policy with bundled batteries and relies on Archestra's `Check OpenAPPA Guardrails` check instead. Validation failures do not block merges unless enforced in repository CI.
