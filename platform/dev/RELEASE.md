# Release Checklist

> **TL;DR**
> - **Two tracks.** `main` ships release candidates (`1.5.0-rc.N`). `release/X.Y` ships stable patches (`1.4.Z`).
> - **To release:** merge the Release Please PR on that branch, then a second Engineering member approves the publisher run (`stable-release` environment) within 6 hours. Publication is automatic after that.
> - **Merging the release PR is the go button.** Test and qualify before you merge, not after.
> - **One release at a time per branch.** The next release PR waits until the previous one publishes.
> - **Stable fix:** land it on `main`, add the `backport release/X.Y` label, then review and queue the generated backport PR. Bug fixes only: no features, refactors, or migrations.
> - **CVEs block releases.** Fixable critical/high findings stop publication. The nightly scan posts to #alerts; fix on `main` and backport before you release.
> - **New stable line:** a repo admin runs `.github/scripts/stable-line.py` (`plan`, `cut`, `handoff`). See [Cut A New Stable Feature Line](#cut-a-new-stable-feature-line).
> - **Something failed?** See [Troubleshooting](#troubleshooting). Use **Re-run all jobs**, not **Re-run failed jobs**. Never reuse a version number.

Archestra uses two release pipelines:
- **Release candidate (RC):** Automatic prereleases from `main` (for example, `1.4.0-rc.14`).
- **Stable:** Automatic releases from `release/X.Y` (for example, `1.3.52` or `1.4.0`).

[Release-please](https://github.com/googleapis/release-please-action#supporting-multiple-release-branches) manages versions and changelogs. GitHub Actions builds the artifacts. `archestra/platform:latest` follows the newest published release, RCs included, and never moves backward. Every other image's `latest` moves only on stable releases, because stable platforms reference the agent images by that tag.

New companion and agent images publish to `ghcr.io/archestra-ai`. The platform image remains on Docker Hub at `archestra/platform`, and the Helm OCI chart keeps its existing GAR URL. Scanned OCI archives upload by immutable digest without temporary `candidate-` tags. Existing released images remain at their original addresses.

## Image CVE Gate

Release Please PR updates on `main` and `release/X.Y` must pass image scanning before queue entry. Every update builds the Platform full/slim, MCP Server Base, and p4 Shim candidates from that event's synthetic merge commit. A successful scan applies only to that PR head, base, and merge candidate; a changed revision requires a new run. An API error, build error, scanner error, cancellation, or missing result blocks the gate. The policy remains fixable critical/high CVEs.

Ordinary PRs and merge groups report an explicit no-scan decision. Source/dependency security checks, builds, tests, and E2E checks still run under their existing policies. For an ad hoc byte scan, use **Docker Image Scanning** workflow dispatch with the exact E2E image SHA; the former `run-docker-scan` label does not trigger scans.

Release builds independently scan the exact immutable per-architecture digests before assigning version tags. This includes all published Platform, MCP, p4, Sandbox Base, and Agent Catalog images on both release tracks. Digest artifacts must come from the same workflow run and source revision and contain the complete expected architecture set. Release builds do not reuse previously tagged images or prior scan results. A failure prevents that image's version tag and blocks GitHub release publication; successful sibling builds and the prerelease chart may already exist, so use the existing same-run recovery procedure. Stable publication still requires separate artifact qualification and environment approval. Untagged build digests are uploaded before scanning so Scout can inspect them.

### Catch Findings Before A Release

An advisory published between the queue scan and publication holds the release, and only a new version gets past it. **Nightly Release Image Scan** (`.github/workflows/nightly-release-image-scan.yml`) rebuilds every image a release would publish from the heads of `main` and each branch in `.github/backport-targets.json`, using that line's own image inventory, and scans it under the release policy on `linux/amd64`. Main's Platform full and slim images come from **Nightly Platform Image Byte Scan** instead. Failures post to #alerts; to check that path, dispatch the workflow with `test-alert`, which skips the scan and posts a test message. Fix them on `main` and backport before cutting a release on that line. The scan gates nothing and is never publication evidence.

Base images in the release Dockerfiles are written as `FROM image:version@sha256:digest` on the `FROM` line itself, never through an `ARG`, so Dependabot can read them. Dependabot checks them daily on `main` and each supported release line and proposes patch bumps (minor bumps for Node too) once a release is 7 days old, the organization's supply-chain cooldown. For an advisory inside that window, bump the pin by hand. The sandbox base's uv source image is the exception: `check:sandbox-base` ties it to the non-prebuilt `DEFAULT_BASE_IMAGE` in `archestra-rs/sandbox-core/src/backends/dagger.rs`, so it moves by hand with that constant. The published sandbox runtime uses a separately pinned DHI Python base. `.github/scripts/test_base_image_pins.py` keeps the pins and the Dependabot targets in step with `.github/backport-targets.json`; update `.github/dependabot.yml` when a stable cutover changes the backport targets.

### Roll Out Required Checks

The workflow preserves `Docker Image Scanning (Platform)`, `Docker Image Scanning (MCP Server Base)`, `Docker Image Scanning (p4 Shim)`, and the historical literal `Docker Image Scanning (${{ matrix.name }})` contexts. Each depends on the always-running **Release Image Security** gate. A release scan skipped after a failed prerequisite cannot satisfy these contexts. No repository protection change is required to adopt this compatibility bridge.

1. Merge the workflow change through the current protections. Backport the release tooling to each supported stable branch through its normal protected PR process; changing `main` alone does not update an existing stable branch's workflows.
2. Verify the contexts on an ordinary PR, a Release Please PR update, and a merge group on each track. A release PR must perform real scans; a scan or classification failure must leave the gate and compatibility contexts failed.
3. In a separately approved settings change, replace only the legacy Docker scan contexts with **Release Image Security**, using the existing GitHub Actions integration. Preserve every unrelated required check and queue setting. Keep the compatibility jobs until all applicable rulesets have been read back and verified; remove them in a subsequent PR.

These workflow changes do not fix or suppress current vulnerabilities. Diagnose and repair any blocked release in a separate dependency or image PR.

### Transition From Beta To RC

The next release after `1.4.0-beta.13` uses temporary `release-as: 1.4.0-rc.14` with `prerelease-type: rc`.
Changing only `prerelease-type` does not replace an existing beta suffix in Release Please.
Keep the manifest and published beta versions unchanged until the generated RC release PR updates them.
After `1.4.0-rc.14` publishes, remove only `release-as` so rolling releases continue at `1.4.0-rc.15`.
RCs publish after successful builds once a second Engineering member (not whoever merged or started it) approves it in archestra-ai/release-publisher's `stable-release` environment, and move only `archestra/platform:latest`. Stable releases wait for the same approval. The release run waits up to 6 hours; when nobody approves in time, re-run its failed jobs to send a new request.
Until that release is published, the required **Previous Release Published** check fails the next release PR on the same line (`main` for RCs, `release/X.Y` for its patches), and a comment on the PR names the draft it waits for. The check re-runs on its own once the release is published, or once its draft is deleted to abandon the version.

```mermaid
gitGraph
   commit id: "1.3 cut point"
   branch release/1.3
   checkout main
   commit id: "fix B"
   commit id: "feat C"
   commit id: "rc" tag: "v1.4.0-rc.14"
   checkout release/1.3
   cherry-pick id: "fix B" tag: ""
   commit id: "patch" tag: "v1.3.52"
   checkout main
   commit id: "rc again" tag: "v1.4.0-rc.15"
   branch release/1.4
   commit id: "stable cut" tag: "v1.4.0"
   checkout main
   commit id: "Feat" tag: "v1.5.0-rc.1"
```

## Release A Candidate

If a breaking commit makes Release Please propose a new major version during an RC
track, set a temporary `packages.platform.release-as` in
`.github/release-please/release-please-config.json` to the next unpublished RC on the
intended track. For example, after `1.4.0-rc.35`, use `1.4.0-rc.36`.
Merge the configuration PR and verify the existing release PR updates its version
while retaining the breaking-change notes. The workflow pauses new release PRs while
the override matches the manifest. After that RC publishes, **Release Finalize**
opens a PR that removes only `release-as` and sets it to merge once it is approved
(`stable-line.py clear-release-as`); approve it to resume rolling RCs.

1. [ ] Open the release-please PR on `main` (for example, `1.4.0-rc.14`).
2. [ ] Review the changelog and confirm checks pass, including migration upgrades from the active stable line.
3. [ ] Merge the PR, get a second Engineering member to approve the publisher run (`stable-release`) within 6 hours, and confirm the **Release Please** workflow publishes the RC release.

## Ship A Stable Fix

1. [ ] Land the fix on `main` first. The fix ships automatically in the next RC.
2. [ ] Add the label `backport release/X.Y` for each configured target (for example, `backport release/1.3`).
   - Add the label before or after the main PR merges.
   - Pushes to `main` and backport labels added after merge trigger processing without waiting for the scheduled scan.
   - A five-minute schedule retries outstanding requests. GitHub can delay scheduled runs; the interval is not a delivery guarantee.
   - **Open Backport PRs** cherry-picks the merged commit with `-x` and opens a separate PR per target.
   - The automation opens PRs; it never merges them. Merging a release PR authorizes automatic publication after successful builds.
3. [ ] Review each generated backport PR, confirm its checks pass, then add it to that branch's merge queue.
   - Only include necessary bug fixes. Do not include new features, refactors, or schema migrations.
   - Conflicts and schema changes produce a manual-action comment instead of a pushed backport.
   - Never merge `main` into a release branch.
   - Review the migration compatibility check. A green result does not permit schema migrations in a stable fix.
   - A migration backport is only permissible under the prefix rule below; in practice stable fixes ship without migrations.
4. [ ] Merge the generated release-please patch PR on `release/X.Y` (for example, `1.3.52`).
5. [ ] Complete **Verify Stable Publication** below. Publication runs automatically after the builds; finish qualification before merging the release PR.

### Backport Targets And Recovery

`.github/backport-targets.json` is the explicit list of branches that accept automatic backport requests.
Add each new stable or candidate branch there, and create its `backport release/X.Y` label.
Remove retired branches from that list when making them read-only.
Keep the release-line `docker` entries in `.github/dependabot.yml` on the same branches; `test_base_image_pins.py` fails until they agree, and the nightly release image scan follows the list on its own.
The workflow always runs trusted automation from the default branch, including manual retries.
Automatic backports only accept merged PRs from branches in this repository targeting the default branch.
PRs from forks are ineligible, including through scheduled scans and manual retries.
Each automatic run scans all outstanding labels, so overlapping triggers can share one job.

Use **Open Backport PRs → Run workflow** to retry a merged main PR.
Supply its number and, optionally, one configured target branch.
An existing backport PR, including a closed PR, is not duplicated or reopened.
Label requests remain discoverable after workflow outages. Remove the request label when abandoning a backport.
An existing backport branch is never force-pushed or reset.
A push that succeeded before PR creation failed can resume if its source provenance matches.

For conflicts, create a manual branch from the release target and resolve the cherry-pick:

```bash
git checkout -b backport/fix-name origin/release/X.Y
git cherry-pick -x <main-commit-sha>
```

Open a PR against `release/X.Y` and complete the same review and release checks.
A schema migration is not eligible for automatic backporting; prepare a stable fix without it.

The workflow uses the existing release GitHub App token so generated PRs trigger CI.
Backport PRs receive the usual reviewer assignment and run checks even though the release App authored them.

## Migration Compatibility Across Release Tracks

A higher application version does not guarantee a compatible migration history.
Drizzle runs migrations newer than the database's latest recorded journal timestamp.
A stable backport can advance that timestamp past beta-only migrations.
The next beta upgrade can then report success while required columns remain missing.

Every deployed stable version must upgrade cleanly to the next stable patch, to
any later beta, and to the next stable line. The rule that guarantees this is
the **prefix rule**: a stable branch's migration history must remain a prefix
of main's, matching migrations by SQL content so renamed backports count.
Backport a migration only when every earlier main migration is already on the
stable branch. While the rule holds, upgrading any stable release applies
exactly the remaining suffix of main's history in canonical order, so schema
and data migrations converge with every other upgrade path.

PR validation checks upgrades within a release line and from stable to main.
Backport PRs also check their resulting stable history against main.
Release creation repeats the check against the current branch refs.
Keep these guards on both main and the active stable branch.

PR validation also replays the real upgrade. Backend `test:migration-upgrades`
migrates a database with each active stable line's latest released migration
history, upgrades it to the PR's history with the real Drizzle migrator, and
requires the schema to match a fresh install, no migration to apply twice, and
pre-existing data to survive.

The checker recognizes identical SQL under different backport filenames.
It rejects migrations that would be skipped or replayed, and missing source SQL.
It does not validate SQL semantics, dependency order, or database lock safety.
Continue testing the actual upgrade against the saved release artifacts.

If a published release already created a gap:

1. Add a new idempotent repair on main, newer than both migration histories.
2. Cover every skipped change and preserve values on already-migrated databases.
3. Register the reviewed SQL hashes in `backend/src/database/migrations/upgrade-repairs.json`.
4. Test with the real Drizzle migrator, including a database whose ledger already advanced past the gap.
5. Publish the repaired beta before directing affected stable installations to that beta.

Do not edit shipped migration SQL, renumber its timestamps, or rewind a database's migration ledger.
The ordinary backend test snapshot executes SQL directly and cannot detect timestamp-based skips.
See [migration upgrade checks](../backend/src/database/migrations/README.md) for commands and repair coverage rules.

## Cut A New Stable Feature Line

This is a complete cutover. Once the new stable release publishes, it becomes the only supported stable line, and the previous line stops getting backports and Dependabot updates. The previous line stays open unless you lock it (step 9). A repository admin runs the cut with `.github/scripts/stable-line.py`: only admins create `release/*` branches, and the release automation has no admin rights. Contributors do not change their workflow. The steps below use `1.5` (cut from `1.5.0-rc.N`, previous line `1.4`); `plan` prints the actual versions.

Rulesets belong to Terraform in archestra-ai/infra: the per-line merge queue and end-of-life rulesets follow `github/org/archestra-release-lines.json`. Never change them through the API or settings UI; the next apply reverts it.

**Before cut day**

1. [ ] In archestra-ai/infra, add `"1.5"` to `mergeQueue` in `github/org/archestra-release-lines.json`, merge it, and wait for its Terraform apply. A ruleset for a branch that does not exist yet applies once the branch is created.
2. [ ] Choose a qualified RC published after `stable-line.py` landed on `main`; `plan` rejects an older one, because Release Finalize runs the new line's own copy of the script.

**Cut**

3. [ ] Get explicit approval for the stable cut: the RC tag, `1.5.0`, `release/1.5`, whether `release/1.4` gets locked, and the PRs below.
4. [ ] Preview it. `plan` only reads; fix every `BLOCKED` line and rerun:
   ```bash
   python3 .github/scripts/stable-line.py plan --rc-tag platform-v1.5.0-rc.N
   ```
5. [ ] Cut it:
   ```bash
   python3 .github/scripts/stable-line.py cut --rc-tag platform-v1.5.0-rc.N
   ```
   - Creates `release/1.5` at the RC's commit and the `backport release/1.5` label. Creating the branch starts a **Release Please** run on it that fails its release policy check, because the branch still has main's RC configuration; that is expected and changes nothing. When the RC commit lacks a check that the `release/*` ruleset requires on creation (on `main` the check is named `Supply-Chain Policy`, the ruleset requires `Supply Chain Policy`), it sets that ruleset's `do_not_enforce_on_create` for the creation only, then restores and reads it back, even when creation fails.
   - Opens a PR to `release/1.5` with the **Stable cut** settings below and a new `platform/release-line.json` that records the cut. The file is under `platform/`, so Release Please opens the `1.5.0` release PR once it merges.
   - Opens a PR to `main` with the **Next RC** `release-as`, and a copy of each `release/1.4` Dependabot entry for `release/1.5`, so `1.5.0` gets the same dependency fixes as the line it replaces. Release Please reuses the open RC release PR and renames it to `1.6.0-rc.1`. Do not merge that open release PR until this PR merges: as `1.5.0-rc.N+1` it would ship main commits that `release/1.5` lacks. After the rename, the RC can be published whenever it is ready; it does not wait for `1.5.0`.
   - Both PRs merge on their own after checks pass and a Core reviewer approves them (they change release configuration).
   - Rerunning `cut` resumes after any failure: it keeps what exists and stops on anything it did not make. If it reports that a ruleset did not restore, dispatch the infra **Terraform apply** workflow for `github/org` before anything else.
6. [ ] Until `1.5.0` publishes, backports still target `release/1.4` only. Recreate every still-required `release/1.4` fix as a `cherry-pick -x` backport to `release/1.5` through a PR from `backport/release-1.5/pr-<main PR>`, the branch name Open Backport PRs uses, so `handoff` recognizes it. Merge them and wait for the release PR to update.
7. [ ] Finish the upgrade guide on `release/1.5`. See **Write The Upgrade Guide** below. The `Release Freeze Check` on the `1.5.0` release PR fails until it exists.
8. [ ] Verify the generated `1.5.0` release PR and its required checks. Complete qualification before merging: publication runs automatically after successful builds.

**Hand off from the previous line, then publish**

9. [ ] Run `handoff`; it stops at the first unmet condition, so rerun it after each fix:
   ```bash
   python3 .github/scripts/stable-line.py handoff --line 1.5
   ```
   - No `release/1.4` Release Please run is active and no `1.4.Z` draft release awaits publication.
   - Every PR merged into `release/1.4` after the cut is on `release/1.5`: its source commit is in `release/1.5`'s history, or a `backport/release-1.5/pr-<N>` PR merged. It lists other PRs (hand-made backports, and Dependabot PRs merged before `release/1.5`'s own entries landed) to check by hand; that check is yours, `handoff` does not block on them.
   - Optional: lock `release/1.4`. Move `"1.4"` from `mergeQueue` to `readOnly` in archestra-ai/infra, label that PR `terraform-allow-destroy` (it destroys the line's queue ruleset), merge it, wait for its Terraform apply, and rerun `handoff`; it then closes `release/1.4`'s open PRs with an end-of-life comment. Left open, the line keeps its merge queue and its open PRs.
10. [ ] When you are ready to announce, merge the `1.5.0` release PR through the queue, have a second Engineering member approve the publisher run within 6 hours, and complete **Verify Stable Publication**.

**After publication (automatic; approve the PRs)**

- Before publishing `1.5.0`, **Release Finalize** adds an "Upgrading from 1.4" header to its GitHub release: the upgrade guide, the `1.5.0` RC releases up to the one it was cut from, and a comparison with the newest published `1.4.Z`. Release Please's changelog alone covers only the changes since the last RC. When the header cannot be added, the step fails visibly and the release publishes without it; edit the release by hand.
- **Release Finalize** opens the PR removing the consumed `release-as` from `release/1.5`; future patches become `1.5.1`, `1.5.2`, and so on. It does the same on `main` once `1.6.0-rc.1` publishes, which resumes rolling RCs.
- **Move Release Line** opens the PR on `main` that moves backports, the nightly image scan, and client-version updates to `release/1.5`, and removes the `release/1.4` Dependabot entries.
- archestra.ai serves `/docs/v1.5` on its own: the website builds a docs version for every `release/X.Y` from `1.4` on, at the next `main` commit after the branch exists.

### Write The Upgrade Guide

Every new stable line ships a page that tells platform admins how to upgrade from the previous line, for example `docs/pages/admin/upgrade-v1-3-to-v1-4.md` on `release/1.4`. Admins read it before they upgrade, so it must be on `release/X.Y` before `X.Y.0` publishes; it then appears in the `vX.Y` docs. The `Release Freeze Check` on the `X.Y.0` release PR fails until `docs/pages/admin/upgrade-v*-to-vX-Y.md` exists.

Write it with the `archestra-upgrade-guide` skill. Start from the draft on `main` (`draft: true`), where PRs collect upgrade notes during the line's development, and remove `draft: true` when it is done: the check rejects a draft. When a later `X.Y.Z` patch adds an admin action, update the page in the same backport.

### Release Please Configuration

`stable-line.py cut` sets `packages.platform` in `.github/release-please/release-please-config.json`:

| Field | Stable cut (`release/1.5`) | Next RC (`main`) |
| --- | --- | --- |
| `versioning` | `always-bump-patch` | `prerelease` |
| `prerelease` | `false` | `true` |
| `prerelease-type` | Remove field | `rc` |
| `release-as` (temporary) | `1.5.0` | `1.6.0-rc.1` |
| `draft` | `true` | `true` |

`draft: true` creates a draft GitHub release. It does not make the pull request a draft.

## Verify Stable Publication

Merging a release PR on `release/X.Y` builds and publishes the release automatically. There is no post-build manual qualification window. Complete required checks and release qualification before merging; keep image CVE checks and migration checks enabled.

1. [ ] Confirm all build jobs and **Publish release** completed successfully.
2. [ ] Download the `release-helm-chart` and `release-image-*` workflow artifacts for verification.
3. [ ] Install the saved chart in a test environment. Confirm image digests match the build.
4. [ ] Verify a clean install and an upgrade from the previous stable version:
   - Verify database migrations, sign-in, chat, MCP tools, LLM proxy, and background workers.
   - Confirm existing data remains intact after upgrade.
5. [ ] Confirm the GitHub release is published, the Helm chart exists, and each companion and agent image's `latest` points to the new version. `archestra/platform:latest` moves only when no newer release, such as an RC, is published.
6. [ ] Confirm each moved `latest` image tag resolves to the digest from the saved `release-image-*` artifacts.

### Existing Runs And Branches

Apply the workflow change separately to each supported release branch; changing `main` alone does not update their workflows. Existing runs, including reruns, retain their original workflow revision and environment references. Do not approve a pending deployment, change live environment protections, or rerun publication as part of a workflow-only change; each requires explicit authorization after inspecting the affected release and run. Deleting an environment is unnecessary for future runs and causes jobs waiting on its protections to fail.

## Troubleshooting

- **Build failure:** Inspect the failure, then use **Re-run all jobs** on the same workflow run (or the Release Gate message's *Retry*), not **Re-run failed jobs**. Build digests and candidate selections are artifacts of one run attempt, so a re-run of only the failed jobs cannot find the earlier attempt's and fails with `Incomplete release digest set`. A re-run of all jobs promotes the same merge-queue scanned archives again and rebuilds nothing; it works while that scan is under 24 hours old.
- **No release PR after a change outside `platform/`:** Release Please counts only commits under `platform/`. When every commit since the branch's last release tag changes only other paths, such as the stable-cut configuration PR or a `.github/` fix to the release workflow, its run logs `No commits for path: platform, skipping` and opens no release PR. Merge a small change under `platform/` to the branch, then confirm the release PR opens (`X.Y.0` after a stable cut, the next RC on `main`).
- **Qualification fails before merging:** Fix the candidate before merging its release PR. If a failed build has already created an unpublished draft, use the recovery process below with explicit authorization.
- **Abandon an unpublished candidate:**
  1. Cancel the workflow run.
  2. Delete the GitHub draft release. Keep the git tag. (Unpublished draft releases block other releases).
  3. Fix the issue on `main` and backport to the release branch.
  4. Set temporary `release-as` to the next patch (`X.Y.1` after a rejected `X.Y.0`), qualify the fix before merging the new release PR, and verify publication afterward. Never reuse an existing version number.
- **Draft release is held:** While a draft release exists, each push to its branch recovers it by promoting the exact bytes the merge queue scanned for its release commit again; a recovery never rebuilds a version. A push skips that recovery, with a notice, when it would be redundant or cannot succeed: the publisher already has an open or a successful request for the version (Release Finalize then publishes the GitHub release), the draft is older than the 24-hour queue scan evidence, or a release scan found vulnerabilities in those exact bytes (for example, a CVE published after the queue scanned them; the failing run keeps a `release-held-<version>-<sha>` artifact). The last two hold the draft, and the run's summary lists the ways out:
  - Usually, abandon the version as below: delete the draft and keep its tag. The next release PR on the branch, carrying the fix, then proceeds under a new version.
  - When a finding no longer applies (a withdrawn or reclassified advisory) and the queue scan is under 24 hours old, scan the same bytes once more: `gh workflow run release-please.yml --ref <branch> -f retry-held-release=true`.
  - For a release that already handed off, re-run only the **Publish release images and chart** job of its Release Please run; it rebuilds nothing.
- **Cutover fails after the old line is locked but before publication:** Stop. With explicit recovery authorization, cancel the new run, delete its blocking draft but keep its tag, and move the old line back from `readOnly` to `mergeQueue` in archestra-ai/infra `github/org/archestra-release-lines.json` before accepting old-line changes. Resume the cut with a fixed, newly versioned patch candidate; never recreate the tagged version.
- **Partial publication:**
  1. Do not publish artifacts or move `latest` manually.
  2. Inspect GitHub releases and container registries.
  3. Keep the existing draft release and git tag. Obtain explicit retry authorization, then re-run failed jobs in the original workflow run using the saved artifacts. The retry can publish automatically.
  4. Runs from older workflow revisions may still require environment approval; handle those only with explicit authorization.
  5. If the retry fails or state remains inconsistent, stop and investigate.

<details>
<summary>One-time setup — initial rollout</summary>

1. [ ] Freeze existing release automation and close obsolete release PRs.
2. [ ] Add branch protection rules for `release/*`.
3. [ ] Create `release/1.3` from the latest stable tag (`platform-v1.3.51`). In its release-tooling-only PR, keep the manifest at that tag's version; set `versioning: always-bump-patch`, `prerelease: false`, and `draft: true`; remove `release-as` and `prerelease-type`.
4. [ ] On `main`, configure beta settings with temporary `release-as: 1.4.0-beta.1`.
5. [ ] Confirm registry credentials work for release branches.
6. [ ] Unfreeze releases once branches and credentials are ready.

</details>
