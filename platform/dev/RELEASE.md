# Releasing Archestra

## TL;DR For Humans

Two release tracks: **RCs** publish from `main` (`1.5.0-rc.N`), **stable** releases publish from `release/X.Y` (`1.4.45`, `1.5.0`). Release Please opens every release PR for you. Every publication waits for a **second Engineering member** (not you) to approve the run in archestra-ai/release-publisher's `stable-release` environment; the GitHub release publishes on its own after that.

**Publish an RC**

1. Wait until the open `chore(main): release platform X.Y.0-rc.N` PR lists the latest `main` commits, then merge it once its checks pass. Avoid merging to `main` while it sits in the queue (see **Troubleshooting**).
2. Ask a second Engineering member to approve the publisher run.

**Ship a stable fix**

1. Merge the fix to `main`.
2. Add the `backport release/X.Y` label to that PR. A bot opens the backport PR; review it and add it to the queue.
3. Merge the `chore(release/X.Y): release platform X.Y.Z` PR, then get the second approval.

**Cut a new stable line** (a repository admin, usually with an agent running the `managing-archestra-releases` skill; `1.5` as the example)

1. In archestra-ai/infra, add `"1.5"` to `mergeQueue` in `github/org/archestra-release-lines.json` and merge it.
2. Publish the RC that becomes `1.5.0` (see **Publish an RC**). The cut waits for it: `plan` and `cut` refuse an RC that is not published yet.
3. Preview, then cut:
   ```bash
   python3 .github/scripts/stable-line.py plan --rc-tag platform-v1.5.0-rc.N
   python3 .github/scripts/stable-line.py cut  --rc-tag platform-v1.5.0-rc.N
   ```
4. Add the three workload federation policies `cut` prints (an organization owner or App manager, in each App's settings → Credentials → Workload federation). `release/1.5`'s release runs cannot sign in without them.
5. Approve the two PRs `cut` opens: `release/1.5` configuration and `main`'s `1.6.0-rc.1`. They merge on their own.
6. Get the finished upgrade guide (`docs/pages/admin/upgrade-v1-4-to-v1-5.md`, no `draft: true`) onto `release/1.5`.
7. Run `python3 .github/scripts/stable-line.py handoff --line 1.5` until it passes.
8. When you are ready to announce, merge the `1.5.0` release PR and get the second approval.
8. Approve the follow-up PRs that Release Finalize and Move Release Line open.

---

**Everything below is the reference for agents.** It is deliberately exact and verbose. Humans can stop at the TL;DR.

## How Releases Work

**When tests run**

GitHub Actions compares the merge group's base and head. A change to the platform version in `.github/release-please/.release-please-manifest.json` runs the full suite before the release PR merges, including RCs on `main` and stable versions on `release/X.Y`. A desktop-only package version bump in `platform/desktop/Cargo.toml` on `main` runs the desktop and CI script suites. Scheduled image builds still supply security scans.

Ordinary PR pushes skip the full application suite and platform production build. Changes to CI, container recipes or `platform/archestra-rs/Cargo.toml` run focused policy tests, including a check that both Docker build stages include every Rust workspace member. A PR that changes the desktop program's inputs runs its tests on Linux and Windows and the clean-image check; the required **Desktop Checks** check holds the PR out of the queue until they pass.

The queue runs static checks, policy checks, code generation and affected backend unit tests. Vitest traces imports from changed backend TypeScript files. Shared packages, native code, migrations, test setup, deleted modules or an empty selection trigger the full backend unit suite. Unrelated groups skip it. Import tracing can miss dynamic dependencies and files read at runtime.

**On Pull Requests** also runs on the default branch nightly at 02:23 UTC. It runs full backend and frontend unit tests, PostgreSQL and native runtime tests, and Rust tests for the platform, desktop and AI Labs. A failure can surface after staging deployment. Each stable branch uses its own copy of the workflows for merge groups.

For earlier feedback, run focused tests locally or add `run-e2e` to the PR. Remove and re-add the label to test a new commit. **Platform E2E Tests** runs nightly and on manual dispatch with additional Firefox, WebKit, SAML, recovery and musl coverage. Migration PRs trigger upgrade simulations. Changes to the proxy benchmarks, timing instrumentation, benchmark workflow or docs updater trigger **LLM Proxy Benchmark**. The daily AI agent benchmark uses the signed staging slim image by digest.

**How changes reach staging**

For deployable changes the `main` merge queue builds the `linux/amd64` `platform-slim` image in parallel with static checks. It reuses unchanged companion images only after verifying their signed provenance. Automatic staging builds have no source-map upload credentials. Manual development builds and releases still produce both platform variants. The last layer of the slim image holds the current frontend. The next build can fetch that layer by digest from a verified image so tabs opened before the rollout can still load their files.

The required **Merge E2E Test Reports** check verifies the build result and saves every staging image digest in `staging-images-<attempt>`. Missing images or a failed upload block the merge. Retry the entire queue run because the tags and receipt are specific to the attempt. Changes confined to excluded tests, desktop sources, screenshot tooling or unrelated CI files skip staging. The desktop release lock, Helm chart and image recipes still trigger it.

For a deployable push, **On commits to main** checks the exact SHA and the latest queue attempt.

- With a valid receipt, it verifies every signed image against the workflow, SHA and run attempt before tagging any image for deployment.
- With no queue run (for example, an admin bypass) or no staging receipt after a successful gate, it rebuilds on `main` using **Deploy Dev Platform Images**. This recovery builds images only. It does not run the release test suite.
- A failed gate, mismatched attempt, expired or invalid receipt, failed verification or API error stops deployment. Investigate the failure before using manual recovery.

Both paths serialize publication per SHA and skip the staging and demo rollout if a newer deployable change has landed. A manual dispatch of **On commits to main** on `main` rebuilds and deploys the current revision.

- **RC:** merging the release PR on `main` publishes `X.Y.0-rc.N`.
- **Stable:** merging the release PR on `release/X.Y` publishes `X.Y.Z`.
- [Release Please](https://github.com/googleapis/release-please-action#supporting-multiple-release-branches) manages versions and changelogs. It counts only commits under `platform/`. GitHub Actions builds, scans, and publishes every artifact; never push images, publish charts, or move tags by hand.
- `archestra/platform:latest` follows the newest published release, RCs included, and never moves backward. Every other image's `latest` moves only on stable releases, because stable platforms reference the agent images by that tag.
- The platform image is on Docker Hub (`archestra/platform`). Companion and agent images publish to `ghcr.io/archestra-ai`. The Helm OCI chart is on GAR. Scanned OCI archives upload by immutable digest.
- Publication: the **Release Please** run builds and scans, hands a request to archestra-ai/release-publisher, and ends. The publisher run waits (up to GitHub's 30 days) for a second Engineering member (not whoever merged or started the release run) to approve its `stable-release` environment, then pushes the public names. **Release Finalize** publishes the GitHub release once that publisher run succeeds (dispatched by the infra Archestra Release Gate, with a scheduled sweep as backup).
- Until a release publishes, the required **Previous Release Published** check fails the next release PR on the same branch, and a comment names the draft it waits for. It re-runs once the release publishes or its draft is deleted.

## Release A Candidate

1. [ ] Release Please keeps a release PR open on `main` (for example, `1.5.0-rc.51`). Review the changelog.
2. [ ] Confirm its checks pass, including the image CVE gate and migration upgrades from the active stable line.
3. [ ] Merge it, get the publisher approval, and confirm the **Release Please** run publishes the RC.

If a breaking commit makes Release Please propose a new major version during an RC track, set a temporary `packages.platform.release-as` in `.github/release-please/release-please-config.json` to the next unpublished RC (after `1.4.0-rc.35`, use `1.4.0-rc.36`). Merge that configuration PR and confirm the open release PR updates its version and keeps the breaking-change notes. The workflow pauses new release PRs while the override matches the manifest. After that RC publishes, **Release Finalize** opens a PR that removes only `release-as` and merges once approved (`stable-line.py clear-release-as`).

## Ship A Stable Fix

1. [ ] Land the fix on `main`. It ships in the next RC automatically.
2. [ ] Add `backport release/X.Y` for each branch in `.github/backport-targets.json`, before or after the main PR merges.
   - **Open Backport PRs** cherry-picks the merged commit with `-x` and opens one PR per target from `backport/release-X.Y/pr-<main PR>`. Pushes to `main` and labels added after merge trigger it; a five-minute schedule retries outstanding requests (GitHub may delay it).
   - It opens PRs and never merges them.
3. [ ] Review each backport PR, confirm its checks pass, and add it to that branch's merge queue.
   - Only necessary bug fixes: no features or refactors. Lines before `release/1.3` (and un-injected branches) exclude schema migrations; `release/1.3+` branches with the migration-backport tooling accept occasional expand-only, commutative Drizzle migrations via the standard `backport release/X.Y` label, which the Backport Fixer agent handles automatically (see **Migration Compatibility**).
   - Conflicts and Drizzle schema/migration backports are automatically handed to the Backport Fixer agent (or receive manual-action instructions when the agent is disabled or the target branch lacks the tooling) instead of pushing a raw cherry-pick.
   - Never merge `main` into a release branch.
4. [ ] Merge the release PR on `release/X.Y` (for example, `1.4.46`) after qualification, then complete **Verify Stable Publication**.

### Backport Targets And Recovery

- `.github/backport-targets.json` lists the branches that accept automatic backports. The automation reads it from the default branch, including for manual retries. Keep the release-line `docker` entries in `.github/dependabot.yml` on the same branches; `test_base_image_pins.py` fails until they agree. The nightly release image scan follows the list on its own.
- The weekly **Docs Refresh** (docs screenshots and LLM proxy benchmark numbers) runs on `main` and starts a run on each listed branch that has `.github/workflows/docs-refresh.yml`. A listed line without that file is skipped, and its published docs (`/docs/vX.Y`) keep the screenshots and numbers it was cut with. A line cut from a `main` that has the workflow carries it.
- A new line is enabled once the cut's `main` pull request merges (it adds the line after the supported one), not when `X.Y.0` publishes. Backports merged before `X.Y.0` publishes ship in `X.Y.1`: Release Please opens no new release PR on the line while its `release-as: X.Y.0` is set, and `Previous Release Published` holds the `X.Y.1` release PR until `X.Y.0` is out. A `backport release/X.Y` label added before the line is enabled stays: the five-minute schedule opens its backport once it is. Do not open those backports by hand.
- Only merged PRs from branches in this repository that target the default branch are eligible. Fork PRs are not, including through retries.
- Retry with **Open Backport PRs → Run workflow**: the merged main PR number and, optionally, one target. An existing backport PR (open or closed) is not duplicated or reopened, and an existing backport branch is never force-pushed or reset; investigate an unexpected one instead of deleting it.
- Remove the request label to abandon a backport.
- The workflow uses the release GitHub App token, so its PRs run CI and get the usual reviewers.

On a conflict, backport by hand and open a PR against `release/X.Y`:

```bash
git checkout -b backport/release-X.Y/pr-<main PR> origin/release/X.Y
git cherry-pick -x <main-commit-sha>
```

## Cut A New Stable Feature Line

A complete cutover: once `X.Y.0` publishes, it is the only supported stable line, and the previous line stops getting backports and Dependabot updates. The previous line stays open unless you lock it (step 9). The steps use `1.5` (cut from `1.5.0-rc.N`, previous line `1.4`); `plan` prints the real versions.

- `.github/scripts/stable-line.py` (`plan`, `cut`, `handoff`) does the GitHub work. A repository admin runs it with `gh` logged in: only admins create `release/*` branches.
- Rulesets belong to Terraform in archestra-ai/infra (`github/org/archestra-release-lines.json`). Never change them through the API or settings UI; the next apply reverts it.
- Do not run `cut` without explicit operator approval of: the RC tag, `1.5.0`, `release/1.5`, whether `release/1.4` gets locked, any ruleset exemption `plan` notes, and the PRs below. That approval covers `cut`, its PRs, and `handoff`. Merge the `1.5.0` release PR only when the operator says to publish.

**Before cut day**

1. [ ] In archestra-ai/infra, add `"1.5"` to `mergeQueue`, merge, and wait for its Terraform apply. `plan` checks it is in place; GitHub also applies it to creating the branch, so `cut` turns it off for that one call.
2. [ ] Pick the RC to ship. It must be published and contain `stable-line.py` (`plan` rejects an older one, because Release Finalize runs the new line's own copy of the script). To ship the commits in main's open release PR, merge and publish it first; then cut from that RC.

**Cut**

3. [ ] Get the approval above.
4. [ ] Preview. `plan` only reads; fix every `BLOCKED` line and rerun:
   ```bash
   python3 .github/scripts/stable-line.py plan --rc-tag platform-v1.5.0-rc.N
   ```
5. [ ] Cut:
   ```bash
   python3 .github/scripts/stable-line.py cut --rc-tag platform-v1.5.0-rc.N
   ```
   - Creates `release/1.5` at the RC's commit and the `backport release/1.5` label. When the RC commit lacks a check the `release/*` ruleset requires, it sets that ruleset's `do_not_enforce_on_create` for the creation only. Every check that ruleset requires must also be required on `main` (infra's Terraform plan fails otherwise): a line cut from `main` only runs `main`'s jobs, and a check it never reports blocks every pull request into the line. GitHub also refuses to create a branch that an active merge queue rule covers, so it sets the `release/1.5` merge queue ruleset to `disabled` for the creation too. It restores and reads back both, even when creation fails.
   - Creating the branch starts a **Release Please** run on it that fails its release policy check, because the branch still has main's RC configuration. That is expected and changes nothing.
   - Opens a PR to `release/1.5` (branch `automation/stable-cut-1.5`) with the **Stable cut** settings below and a new `platform/release-line.json` recording the cut. The file is under `platform/`, so Release Please opens the `1.5.0` release PR once it merges.
   - Opens a PR to `main` (branch `automation/release-as-1.6.0-rc.1`) with the **Next RC** `release-as`, a copy of each `release/1.4` Dependabot entry for `release/1.5`, and `release/1.5` added to `.github/backport-targets.json` after `release/1.4`, so `backport release/1.5` works as soon as it merges. Release Please renames main's open release PR to `1.6.0-rc.1`. **Do not merge main's release PR until this PR merges**: as another `1.5.0-rc` it would ship main commits that `release/1.5` lacks.
   - Prints the workload federation policies `release/1.5` needs. The release workflows mint their GitHub App tokens without a stored key: each App (archestra-platform-releaser for Release Please and Release Finalize, archestra-automation-bot for Docs Refresh) trusts one workflow file on one branch, and policies have no API. **Before approving the PRs below**, an organization owner or App manager adds each printed policy in the App's settings (Credentials → Workload federation → New policy: repository `archestra`, the workflow file, branch `release/1.5`, the printed events). Without them every Release Please run on `release/1.5` fails at its token step with `401`. An App holds at most 10 policies, which fits main plus three lines during a cutover.
   - Both PRs are set to auto-merge. They change release configuration, so they need a Core reviewer's approval (ruleset "CI and release paths need a second approval").
   - Rerunning `cut` resumes: it keeps what exists and stops on anything it did not make. If it reports that a ruleset did not restore, dispatch the infra **Terraform apply** workflow for `github/org` before anything else.
6. [ ] Until `1.5.0` publishes, automatic backports still target only `release/1.4`. Recreate every still-required `release/1.4` fix that merged after the cut as a `cherry-pick -x` PR to `release/1.5` from `backport/release-1.5/pr-<main PR>`, so `handoff` recognizes it.
7. [ ] Get the finished upgrade guide onto `release/1.5` (see **Write The Upgrade Guide**). The `Release Freeze Check` on the `1.5.0` release PR fails until it is there.
8. [ ] Verify the generated `1.5.0` release PR and its required checks. Finish qualification before merging: publication runs automatically after the builds.

**Hand off from the previous line, then publish**

9. [ ] Run `handoff`. It stops at the first unmet condition; rerun it after each fix:
   ```bash
   python3 .github/scripts/stable-line.py handoff --line 1.5
   ```
   - No `release/1.4` Release Please run is active, and no `1.4.Z` draft release awaits publication.
   - Every PR merged into `release/1.4` after the cut is on `release/1.5`: its source commit is in `release/1.5`'s history, or a `backport/release-1.5/pr-<N>` PR merged. Other PRs (hand-made backports, and Dependabot PRs merged before `release/1.5`'s own entries landed) are listed for you to check by hand; `handoff` does not block on them.
   - Optional lock: move `"1.4"` from `mergeQueue` to `readOnly` in archestra-ai/infra, label that PR `terraform-allow-destroy` (it destroys the line's queue ruleset), merge, wait for the apply, and rerun `handoff`; it then closes `release/1.4`'s open PRs with an end-of-life comment and prints `release/1.4`'s workload federation policies: delete them in each App's settings. Left open, the line keeps its merge queue and open PRs.
10. [ ] When the operator says to publish, merge the `1.5.0` release PR through the queue, get the publisher approval, and complete **Verify Stable Publication**.

**After publication (automatic; approve the PRs)**

- Before publishing `1.5.0`, **Release Finalize** adds an "Upgrading from 1.4" header to its GitHub release: the upgrade guide link, the `1.5.0` RCs up to the cut, and a comparison with the newest published `1.4.Z`. If that fails, the release publishes without it; edit the release by hand.
- **Release Finalize** opens the PR removing the consumed `release-as` on `release/1.5` (patches continue at `1.5.1`), and does the same on `main` once `1.6.0-rc.1` publishes, which resumes rolling RCs.
- **Move Release Line** opens the PR on `main` that leaves `release/1.5` alone in `.github/backport-targets.json` (backports, the nightly image scan, client-version updates) and removes the `release/1.4` Dependabot entries.
- archestra.ai serves `/docs/v1.5` at the next `main` commit after the branch exists.
- The next Monday's **Docs Refresh** opens `automation/docs-refresh/release/1.5`, once the Docs Refresh federation policy for `release/1.5` is in place. Its PR waits for review like any release-line change.

### Write The Upgrade Guide

Every new stable line ships `docs/pages/admin/upgrade-vA-B-to-vX-Y.md` (for example `upgrade-v1-4-to-v1-5.md`). It must be on `release/X.Y`, without `draft: true`, before `X.Y.0` publishes; the `Release Freeze Check` on the `X.Y.0` release PR enforces it. Write it with the `archestra-upgrade-guide` skill, starting from the draft that PRs collect on `main` during the line's development.

`release/X.Y` is cut from an RC commit, so it inherits the guide as it was on `main` at that commit. Finish it with a PR to `main` and a `cherry-pick -x` PR to `release/X.Y` (or finish it on `main` before the RC you cut from). When a later `X.Y.Z` patch adds an admin action, update the page in the same backport.

Once `X.Y.0` publishes, delete the guide from `main` and redirect its URL to `/docs/vX.Y/...` in `docs/redirects.json`. The guide stays on `release/X.Y`; `main` carries only the draft for the next line.

### Release Please Configuration

`cut` sets `packages.platform` in `.github/release-please/release-please-config.json`:

| Field | Stable cut (`release/1.5`) | Next RC (`main`) |
| --- | --- | --- |
| `versioning` | `always-bump-patch` | `prerelease` |
| `prerelease` | `false` | `true` |
| `prerelease-type` | Remove field | `rc` |
| `release-as` (temporary) | `1.5.0` | `1.6.0-rc.1` |
| `draft` | `true` | `true` |

`draft: true` creates a draft GitHub release, not a draft PR.

## Verify Stable Publication

There is no manual window after the build: qualify before merging the release PR.

1. [ ] Confirm all build jobs and **Publish release** succeeded.
2. [ ] Download the `release-helm-chart` and `release-image-*` workflow artifacts.
3. [ ] Install the saved chart in a test environment and confirm the image digests match the build.
4. [ ] Verify a clean install and an upgrade from the previous stable version: migrations, sign-in, chat, MCP tools, LLM proxy, background workers, and that existing data survives.
5. [ ] Confirm the GitHub release is published, the Helm chart exists, and each companion and agent image's `latest` points to the new version (`archestra/platform:latest` moves only when no newer release, such as an RC, is published).
6. [ ] Confirm each moved `latest` tag resolves to the digest in the saved `release-image-*` artifacts.

Workflow changes reach a release branch only through its own PR; changing `main` does not update them. Existing runs, including reruns, keep their original workflow revision and environment references. Approving an older run's pending deployment, changing live environment protections, or re-running publication each need explicit authorization after inspecting that run. Do not delete environments: jobs waiting on their protections fail.

## Image CVE Gate

- **Platform release groups** on `main` and `release/X.Y` build and scan both architectures of every release image before merge. A pass applies to the combined candidate. An API, build or scanner error, cancellation or missing result blocks the release.
- **PR pushes and ordinary merge groups** report an explicit no-scan decision. The staging build runs independently. For an ad hoc scan, dispatch **Docker Image Scanning** with the exact E2E image SHA.
- **Release builds** scan the exact per-architecture digests of every published image (Platform, MCP, p4, Sandbox Base, Agent Catalog) before tagging. Digests must come from the same run and source revision with the full architecture set; nothing reuses earlier images or scans. A failure blocks that image's tag and the GitHub release; sibling images and the prerelease chart may already exist, so recover in the same run (see **Troubleshooting**).

### Catch Findings Before A Release

An advisory published between the queue scan and publication holds the release, and only a new version gets past it.

- **Nightly Release Image Scan** rebuilds every image a release would publish from `main` and each branch in `.github/backport-targets.json` and scans it under the release policy (`linux/amd64`). Main's Platform full/slim come from **Nightly Platform Image Byte Scan**. Failures post to #alerts (`test-alert` dispatch input posts a test message), except main's on a night the Release Fixer agent takes main's release candidate: it fixes those, and nightly E2E failures, before it queues the release. It gates nothing. **Before merging a release PR, check its latest run**, and dispatch it on demand to confirm a fix.
- Image Dockerfiles declare `ARG OS_PACKAGES_REFRESHED=<date>` before their Debian/Alpine package steps, because BuildKit caches those layers on their text. **Refresh OS Packages** moves the date every Monday with a PR per line. When a finding is already fixed in the distribution, move the date (`python3 .github/scripts/refresh-os-packages.py`) instead of adding a version floor.
- Base images are pinned as `FROM image:version@sha256:digest` on the `FROM` line (never through an `ARG`) so Dependabot can bump them daily on `main` and each release line, once a release is 7 days old. Inside that window, bump by hand. Exception: on release lines up to 1.5, the sandbox base's uv source image moves by hand with `DEFAULT_BASE_IMAGE` in `archestra-rs/sandbox-core/src/backends/dagger.rs` (`check:sandbox-base` ties them). `test_base_image_pins.py` keeps pins and Dependabot targets in step with `.github/backport-targets.json`.

### Pending: Required Check Migration

The **Release Image Security** gate always runs; the legacy contexts `Docker Image Scanning (Platform)`, `(MCP Server Base)`, `(p4 Shim)`, and the literal `Docker Image Scanning (${{ matrix.name }})` depend on it and are still the required checks on `main` and `release/*`. To finish, in a separately approved infra change replace only those contexts with **Release Image Security** (GitHub Actions integration), read back every ruleset, then remove the compatibility jobs in a later PR.

## Migration Compatibility

Every deployed stable version must upgrade cleanly to the next patch, to any later RC, and to newer stable lines. Raw `drizzle-kit migrate` applies only migrations newer than the database's latest recorded journal timestamp; on `release/1.3+` (for migrations newer than the fixed one-time `platform-v1.3.81` historical cutoff `HASH_TRACKED_MIGRATIONS_AFTER_WHEN = 1788918138111`), once the migration-backport tooling is present on a stable branch, `scripts/migrate-with-lock.mjs` pre-filters `drizzle.__drizzle_migrations` by SHA-256 SQL hash via `scripts/stage-pending-migrations.mjs` and stages an ephemeral pending-only `_journal.json` for `drizzle-kit migrate` whenever an out-of-order or cross-branch backport gap exists.

- **Pre-1.3 lines (`release/1.2` and earlier) and un-injected branches:** must remain a timestamp-ordered prefix of `main`'s migration history; stable fixes there ship without schema migrations.
- **`release/1.3+` occasional migration backports (including different backports across `1.3`, `release/1.4`, `release/1.5`):** allowed once the migration-backport infrastructure PR has been backported onto the target `release/X.Y` branch, when the migration landed on `main` first, is strictly expand-only (never `allow-breaking`) and commutes with skipped `main` migrations, keeps byte-identical SQL (same SHA-256 hash as `main`), and regenerates branch-local Drizzle snapshots + compact fork-gap timestamps (`maxPriorWhen + 1`) on the stable branch via `pnpm --dir backend db:backport-migration`. Adding `backport release/X.Y` requires no additional label: when a PR touches database schemas or migrations, **Open Backport PRs** automatically hands it to the Backport Fixer agent, which runs `db:backport-migration` instead of pushing a raw cherry-pick.
- **Checks** in `.github/workflows/database-migration-checks.yml` enforce the `release/1.3+` floor for backport labels on `main` PRs that touch database schemas or migrations. PRs that change schemas, migrations or migration tooling and every platform release group run PGlite released-tag replays (`test:migration-upgrades`) and PostgreSQL 18 verification (`check:migration-backports:postgres`). Each labeled target gets a backport simulation. Ordinary queue groups check labels, static upgrade paths, the Drizzle journal and SQL without repeating the database replays.
- **Repairing a shipped gap or non-commuting SQL:** add a new idempotent repair migration on `main`, newer than both histories, covering every skipped or diverged change and preserving values on already-migrated databases. Register its SQL hashes in `backend/src/database/migrations/upgrade-repairs.json`, test it with `test:migration-upgrades`, and land it on `main` before merging the affected stable change.
- Never edit shipped migration SQL, renumber shipped timestamps, or rewind a database's migration ledger.

See [migration upgrade checks](../backend/src/database/migrations/README.md) for commands.

## Troubleshooting

- **Build failure:** use **Re-run all jobs** on the same run (or the Archestra Release Gate message's *Retry*), never **Re-run failed jobs**: digests and candidate selections are per-attempt artifacts, so a partial re-run fails with `Incomplete release digest set`. A full re-run promotes the same queue-scanned archives again without rebuilding, while that scan is under 24 hours old.
- **Release PR dropped from the queue, or Release Please fails with `Error updating ref heads/release-please--…`:** Release Please cannot push to a release PR's branch while that PR waits in the merge queue. A commit landing on the branch meanwhile fails that Release Please run and leaves the queued PR stale, and the queue then drops it. Take the PR out of the queue if it is still there, re-run the failed Release Please run (all jobs), confirm the PR now sits on the branch head and lists the new commits, then queue it again.
- **No release PR after a change outside `platform/`:** Release Please logs `No commits for path: platform, skipping`. Merge a small change under `platform/` to the branch.
- **Qualification fails before merging:** fix the candidate first. If a failed build already created an unpublished draft, abandon it as below.
- **Abandon an unpublished candidate** (explicit authorization required):
  1. Cancel the workflow run.
  2. Delete the GitHub draft release; keep the git tag. Unpublished drafts block later releases.
  3. Fix on `main` and backport.
  4. Set a temporary `release-as` to the next patch (`X.Y.1` after a rejected `X.Y.0`). Never reuse a version number.
- **Draft release is held:** each push to its branch re-promotes the exact bytes the merge queue scanned for its release commit; it never rebuilds. The push skips that, with a notice, when the publisher already has an open or successful request (Release Finalize then publishes), when the draft is older than the 24-hour queue scan, or when a release scan found vulnerabilities in those bytes (the run keeps a `release-held-<version>-<sha>` artifact). The last two hold the draft; ways out:
  - Usually, abandon the version as above; the next release PR carries the fix under a new version.
  - When a finding no longer applies and the queue scan is under 24 hours old, rescan the same bytes: `gh workflow run release-please.yml --ref <branch> -f retry-held-release=true`.
  - For a release that already handed off, re-run only its **Publish release images and chart** job.
- **Cutover fails after the old line is locked but before publication:** stop. With explicit authorization, cancel the new run, delete its blocking draft but keep its tag, and move the old line back from `readOnly` to `mergeQueue` in archestra-ai/infra before accepting old-line changes. Resume with a fixed, newly versioned patch.
- **Partial publication:** never publish artifacts or move `latest` by hand. Inspect releases and registries, keep the draft and tag, and with explicit authorization re-run the original run's failed jobs using its saved artifacts. If that fails or state stays inconsistent, stop and investigate.
