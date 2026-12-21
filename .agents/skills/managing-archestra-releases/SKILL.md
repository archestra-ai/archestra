---
name: managing-archestra-releases
description: "Runs rolling release candidates (RCs), stable patches, and complete stable-line cutovers. Use when backporting fixes, cutting or retiring release branches, configuring release protections, testing artifacts, recovering failed runs, or approving releases."
---

# Managing Archestra Releases

Always read `platform/dev/RELEASE.md` first. It is the authoritative release checklist.
Do not assume `release/1.3` is always the active branch. Check current branches, tags, and settings before acting.

This is an execution skill, not only a guide. Use `git`, `gh`, and the GitHub API to complete every applicable step, create the configuration PRs, monitor them through the merge queue, and verify the resulting state. Do not hand routine steps back to the operator.

## Publication Paths

- **RC (`main`):** Merging a release PR on `main` automatically publishes a release candidate (`X.Y.0-rc.N`). It moves only `archestra/platform:latest`; companion and agent images keep `latest` on the stable line.
- **Stable (`release/X.Y`):** Merging a release PR on `release/X.Y` builds stable artifacts. After all builds succeed, the workflow automatically publishes the release and updates the companion and agent images' `latest`. It moves `archestra/platform:latest` only when no newer release is published.

Both channels publish only after a second Engineering member (not whoever merged or started it) approves its archestra-ai/release-publisher run in the `stable-release` environment. The Release Please run hands the request over and ends; the publisher run waits (up to GitHub's 30 days), and Release Finalize publishes the GitHub release after it succeeds. Finish qualification before merging a release PR. Starting a new stable branch adds configuration steps and uses the same stable publication pipeline.

## Backporting Fixes

1. Land fixes on `main` first. Fixes on `main` ship automatically in the next RC.
2. Read `.github/backport-targets.json` and apply `backport release/X.Y` labels to the source PR for the configured targets. Labels work before or after merge. **Open Backport PRs** creates separate `cherry-pick -x` PRs; it never merges a release PR or starts publication.
3. Monitor the resulting backport PRs and their checks — including the cross-track migration compatibility check and the released-tag upgrade replay. Review the release-specific diff before queueing them under the user's merge authorization.
4. On conflicts, use the manual `cherry-pick -x` procedure in `platform/dev/RELEASE.md`. Include only necessary fixes; no features or refactors. Never merge `main` into release or candidate branches. Lines before `release/1.3` (or `release/X.Y` branches without `scripts/backport-migration.mjs` backported onto them) must obey the prefix rule (no out-of-order migration backports). On `release/1.3+` branches with the migration-backport tooling present, occasional strictly expand-only (no `allow-breaking`), commutative Drizzle migrations already on `main` may be backported — including different subsets across `release/1.3`, `release/1.4`, and `release/1.5` — with the standard `backport release/X.Y` label alone (which automatically triggers pre-merge PostgreSQL 18 simulation in PR CI and delegates post-merge Drizzle metadata regeneration to the Backport Fixer agent) or by running `pnpm --dir backend db:backport-migration` and `pnpm --dir backend test:migration-upgrades` locally.
5. Retry API failures through **Open Backport PRs** workflow dispatch. Existing PRs are not duplicated or reopened, and existing branches are not overwritten. Investigate an unexpected existing branch instead of deleting it.
6. During stable cutover, `stable-line.py cut` creates the `backport release/X.Y` label. `cut`'s `main` PR also adds `release/X.Y` to `.github/backport-targets.json` and its Dependabot entries, so backports start once it merges, before `X.Y.0` publishes (they ship in `X.Y.1`). **Move Release Line** drops the previous line from both once `X.Y.0` publishes. The automation's source of truth is the default branch.
7. The weekly **Docs Refresh** (docs screenshots and LLM proxy benchmark numbers) covers `main` and each line in `.github/backport-targets.json` that has `.github/workflows/docs-refresh.yml`; lines without it are skipped. Its release-line PRs (`automation/docs-refresh/release/X.Y`) need review like any backport. See **Backport Targets And Recovery** in `platform/dev/RELEASE.md`.

## Cutting A New Stable Line End To End

Follow **Cut A New Stable Feature Line** in `platform/dev/RELEASE.md` step by step; it is the only copy of the procedure. `.github/scripts/stable-line.py` (`plan`, `cut`, `handoff`) does the GitHub work. Rules for running it:

- Derive `X.Y`, the previous line, and the next RC from `plan`'s output and live state, never from memory.
- Do not recreate the script's steps through the API. Rulesets belong to Terraform in archestra-ai/infra (`github/org/archestra-release-lines.json`): change them only by a PR to that file, since the next apply reverts any other change.
- Do not run `cut` until the operator explicitly authorizes this stable cut. Present one approval with the RC tag, `X.Y.0`, `release/X.Y`, whether the previous line gets locked, the scoped `do_not_enforce_on_create` exemption if `plan` notes one, and the PRs `cut` opens. That approval covers `cut`, the infra PRs, the configuration PRs, and `handoff`. Merge the `X.Y.0` release PR only when the operator says to publish.
- `cut` needs a repository admin's `gh` login. If it stops, read the error and rerun it; it resumes. A ruleset that did not restore is an incident: have the infra **Terraform apply** workflow re-apply `github/org` before anything else.
- `cut` and `handoff` print the GitHub App workload federation policies the new line needs and the retired line no longer does. Policies have no API, and adding one needs an organization owner or App manager in the App's settings, so this is a human step: ask for it with the exact printed names **before** the cut's PRs merge, or `release/X.Y`'s Release Please and Release Finalize runs fail at their token step with `401`.
- Monitor every PR the cut and its follow-ups open through merge, and confirm rolling RC PRs resume on `main`.

## Safety And Recovery Rules

- **Qualification:** Finish release qualification before merging the release PR. Preserve required CI, image CVE checks, migration checks, the release freeze, and publication ordering guards. Verify the exact saved build artifacts (`release-helm-chart` and `release-image-*`) after automatic publication.
- **Workflow owns publication:** The GitHub Actions workflow handles container image pushes, chart publication, and git tags. Never push release images, publish Helm charts, or update `latest` tags manually.
- **Failed build:** Re-run all jobs in the same workflow run (not only the failed ones: build digests are per-attempt artifacts). It promotes the same queue-scanned archives again while that scan is under 24 hours old.
- **Failed qualification:** Do not merge the release PR. If an unpublished candidate already exists, cancel the run and delete its GitHub draft release only with explicit recovery authorization, but keep its tag. Fix on `main`, backport to `release/X.Y`, set temporary `release-as` to the next patch (for example, `X.Y.1` after a rejected `X.Y.0`), qualify the fix before merging the new release PR, and verify the new artifacts after publication. Never reuse a failed version number.
- **Cutover failure before publication:** If the old line was locked (optional) but the new workflow cannot begin publication, stop. With explicit recovery authorization, cancel the new run, delete its blocking draft but keep its tag, and move the old line back to `mergeQueue` in archestra-ai/infra before accepting old-line changes. When the cut resumes, fix and backport the cause and use the next patch version; never recreate the tagged candidate.
- **Partial publication:** Keep the draft release and tag. With explicit retry authorization, re-run failed jobs in the original run using the saved artifacts; the retry can publish automatically. Never rebuild already published versions or move `latest` backward.
- **Older workflow revisions:** Existing runs and reruns retain their original environment references. Do not approve pending deployments, change live environment protections, delete environments, or retry publication as part of a workflow-only update. Inspect the affected run and obtain explicit authorization for each consequential action.
- **Explicit authorization:** The stable-cut approval covers its stated branch creation, infra and configuration PRs, release PR merge, and scoped ruleset exemption. Approving an older run's deployment, deleting draft releases, and any action outside the approved plan still require explicit authorization.
- **No hidden handoffs:** Create PRs, queue them, monitor checks, configure rules, and verify releases directly. Ask a human only for the stable-cut approval, the workload federation policies `cut` and `handoff` print, the go-ahead to publish `X.Y.0`, an older run's deployment approval, or an exceptional recovery decision.
