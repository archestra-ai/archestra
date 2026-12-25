#!/usr/bin/env python3
"""Classify PR / merge-group database migration scope and enforce fast backport target rules.

Runs in the lightweight `detect` job of `.github/workflows/database-migration-checks.yml`
before allocating a PostgreSQL service container or installing workspace dependencies:

1. Determines whether the diff between `base_sha` and `head_sha` touches database
   schemas, Drizzle SQL migrations/metadata, or migration runtime/CI tooling.
2. On `pull_request` events targeting `main`, inspects `backport release/X.Y` labels:
   - Any PR touching database schemas or Drizzle SQL migrations/metadata that carries
     `backport release/X.Y` must target `release/1.3+` (no extra opt-in label is needed:
     `validate` automatically simulates applying the SQL & TypeScript schema backport
     onto every labeled `release/X.Y` branch before merge, and the Backport Fixer agent
     runs `db:backport-migration` automatically after merge).
3. On `merge_group` events targeting `main`, inspects each commit in `base_sha..head_sha`
   that touches database schemas or Drizzle migrations, resolves its source PR via commit
   metadata / `merge_group.head_ref` / GitHub REST API, and recovers its live
   `backport release/X.Y` labels so stacked queue runs execute the exact per-PR backport
   compatibility simulation against the combined queue history.
4. Emits `should_run=true|false`, `has_schema_or_sql_changes=true|false`,
   `has_migration_plumbing_changes=true|false`, `backport_targets=release/X.Y,...`, and
   `backport_commits_json={...}` lines for `$GITHUB_OUTPUT`.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

BACKPORT_LABEL_PREFIX = "backport "
MIN_MIGRATION_BACKPORT_LINE = (1, 3)

SCHEMA_PREFIX = "platform/backend/src/database/schemas/"
MIGRATIONS_PREFIX = "platform/backend/src/database/migrations/"
UPGRADE_REPAIRS_PATH = f"{MIGRATIONS_PREFIX}upgrade-repairs.json"

MIGRATION_PLUMBING_EXACT = {
    UPGRADE_REPAIRS_PATH,
    "platform/backend/drizzle.config.ts",
    "platform/backend/scripts/backport-migration.mjs",
    "platform/backend/scripts/backport-migration.test.mjs",
    "platform/backend/scripts/concurrent-index-leftovers.mjs",
    "platform/backend/scripts/concurrent-index-leftovers.test.mjs",
    "platform/backend/scripts/migrate-with-lock.mjs",
    "platform/backend/scripts/migrate-with-lock.postgres.test.mjs",
    "platform/backend/scripts/migration-tag-upgrades.test.mjs",
    "platform/backend/scripts/migration-upgrades.test.mjs",
    "platform/backend/scripts/stage-pending-migrations.mjs",
    "platform/backend/scripts/stage-pending-migrations.test.mjs",
    "platform/backend/scripts/verify-pr-migration-backport.mjs",
    "platform/backend/scripts/verify-pr-migration-backport.test.mjs",
    "platform/backend/src/standalone-scripts/check-drizzle-migration-journal.ts",
    "platform/backend/src/standalone-scripts/check-drizzle-migration-journal.unit.test.ts",
    "platform/backend/src/standalone-scripts/lint-drizzle-migrations.ts",
    ".github/scripts/check-migration-upgrades.py",
    ".github/scripts/test_check_migration_upgrades.py",
    ".github/scripts/pr-migration-check-inputs.py",
    ".github/scripts/test_pr_migration_check_inputs.py",
    ".github/scripts/fetch-release-upgrade-tags.sh",
    ".github/scripts/release-upgrade-tags.py",
    ".github/workflows/database-migration-checks.yml",
}

SUBJECT_PR_RE = re.compile(r"\(#(\d+)\)\s*$")
QUEUE_REF_PR_RE = re.compile(r"(?:^|/)pr-(\d+)-")


def parse_release_line(branch):
    match = re.fullmatch(r"release/(\d+)\.(\d+)", branch)
    if not match:
        return None
    return (int(match.group(1)), int(match.group(2)))


def is_typescript_schema_path(path):
    return path.startswith(SCHEMA_PREFIX)


def is_migration_sql_or_meta_path(path):
    if not path.startswith(MIGRATIONS_PREFIX):
        return False
    # Documentation-only edits to migrations/README.md and static legacy repair
    # coverage manifests (upgrade-repairs.json) do not add/regenerate Drizzle migrations.
    if path in (f"{MIGRATIONS_PREFIX}README.md", UPGRADE_REPAIRS_PATH):
        return False
    return True


def is_schema_or_migration_ddl_path(path):
    return is_typescript_schema_path(path) or is_migration_sql_or_meta_path(path)


def is_migration_plumbing_path(path):
    return path in MIGRATION_PLUMBING_EXACT


def extract_backport_labels(labels):
    targets = []
    seen = set()
    invalid_targets = []

    for raw in labels:
        label = str(raw).strip()
        if label.startswith(BACKPORT_LABEL_PREFIX):
            target = label[len(BACKPORT_LABEL_PREFIX):].strip()
            line = parse_release_line(target)
            if line is None:
                invalid_targets.append(target)
            elif target not in seen:
                seen.add(target)
                targets.append(target)

    targets.sort(key=lambda branch: parse_release_line(branch) or (0, 0))
    return targets, invalid_targets


def validate_ddl_backport_targets(targets, invalid_targets, *, context_prefix="PR"):
    errors = []
    if invalid_targets:
        errors.append(
            f"Invalid backport target label(s) on {context_prefix}: {', '.join(invalid_targets)} "
            "(expected 'backport release/X.Y')."
        )
    unsupported = [
        target
        for target in targets
        if (parse_release_line(target) or (0, 0)) < MIN_MIGRATION_BACKPORT_LINE
    ]
    if unsupported:
        min_str = f"release/{MIN_MIGRATION_BACKPORT_LINE[0]}.{MIN_MIGRATION_BACKPORT_LINE[1]}"
        errors.append(
            f"{context_prefix} modifies database schemas/migrations and requests backport to "
            f"{', '.join(unsupported)}, which predates the Drizzle migration-backport floor ({min_str}+)."
        )
    return errors


def evaluate_pr_inputs(
    changed_paths,
    *,
    base_branch="main",
    labels=(),
    backport_commits_by_target=None,
):
    """Classify changed paths and PR labels, returning `(decision_dict, error_list)`."""
    has_sql_or_meta = any(is_migration_sql_or_meta_path(p) for p in changed_paths)
    has_ts_schema = any(is_typescript_schema_path(p) for p in changed_paths)
    has_ddl = bool(has_sql_or_meta or has_ts_schema)
    has_plumbing = any(is_migration_plumbing_path(p) for p in changed_paths)
    errors = []

    normalized_base = base_branch.removeprefix("refs/heads/")

    if backport_commits_by_target is not None:
        commits_map = {
            target: list(commits)
            for target, commits in backport_commits_by_target.items()
            if commits
        }
        targets = sorted(
            commits_map.keys(),
            key=lambda branch: parse_release_line(branch) or (0, 0),
        )
    else:
        commits_map = {}
        targets, invalid_targets = extract_backport_labels(labels)
        if invalid_targets:
            errors.append(
                f"Invalid backport target label(s): {', '.join(invalid_targets)} "
                "(expected 'backport release/X.Y')."
            )
        if normalized_base == "main" and has_sql_or_meta and targets:
            unsupported = [
                target
                for target in targets
                if (parse_release_line(target) or (0, 0)) < MIN_MIGRATION_BACKPORT_LINE
            ]
            if unsupported:
                min_str = f"release/{MIN_MIGRATION_BACKPORT_LINE[0]}.{MIN_MIGRATION_BACKPORT_LINE[1]}"
                errors.append(
                    f"PR modifies Drizzle migrations and requests backport to {', '.join(unsupported)}, "
                    f"which predates the Drizzle migration-backport floor ({min_str}+)."
                )

    if normalized_base.startswith("release/"):
        base_line = parse_release_line(normalized_base)
        if base_line is not None and base_line < MIN_MIGRATION_BACKPORT_LINE and has_sql_or_meta:
            min_str = f"release/{MIN_MIGRATION_BACKPORT_LINE[0]}.{MIN_MIGRATION_BACKPORT_LINE[1]}"
            errors.append(
                f"PR targets {normalized_base} with Drizzle migration changes, "
                f"but migration backports are only supported on {min_str}+."
            )

    should_run = bool(has_ddl or has_plumbing)
    active_targets = targets if (normalized_base == "main" and has_sql_or_meta) else []
    active_commits_map = commits_map if (normalized_base == "main" and has_sql_or_meta) else {}
    return (
        {
            "should_run": should_run,
            "has_schema_or_sql_changes": has_ddl,
            "has_migration_plumbing_changes": has_plumbing,
            "backport_targets": active_targets,
            "backport_commits_by_target": active_commits_map,
        },
        errors,
    )


def diff_changed_paths(base_sha, head_sha, *, cwd=None):
    output = subprocess.check_output(
        ["git", "diff", "--no-renames", "--name-only", "-z", base_sha, head_sha],
        cwd=cwd,
    ).decode("utf-8", errors="surrogateescape")
    return [path for path in output.split("\0") if path]


def github_api_get(endpoint, *, token="", api_url=""):
    base_url = (api_url or os.environ.get("GITHUB_API_URL") or "https://api.github.com").rstrip("/")
    url = f"{base_url}/{endpoint.lstrip('/')}"
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "archestra-pr-migration-check-inputs",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"

    delays = (2, 5, 15)
    for attempt in range(len(delays) + 1):
        req = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            if exc.code in (429, 500, 502, 503, 504) and attempt < len(delays):
                time.sleep(delays[attempt])
                continue
            body = exc.read().decode("utf-8", errors="replace")[:300]
            raise RuntimeError(f"GitHub API GET {endpoint} failed with HTTP {exc.code}: {body}") from exc
        except urllib.error.URLError as exc:
            if attempt < len(delays):
                time.sleep(delays[attempt])
                continue
            raise RuntimeError(f"GitHub API GET {endpoint} network error: {exc}") from exc


def resolve_merge_group_backport_commits(
    base_sha,
    head_sha,
    *,
    repo,
    merge_group_head_ref="",
    cwd=None,
    api_get=None,
):
    """Inspect commits in `base_sha..head_sha` and recover per-PR backport targets."""
    errors = []
    commits_by_target = {}

    if base_sha == head_sha:
        return commits_by_target, errors

    try:
        ancestry = subprocess.run(
            ["git", "merge-base", "--is-ancestor", base_sha, head_sha],
            cwd=cwd,
            capture_output=True,
            text=True,
        )
        if ancestry.returncode != 0:
            errors.append(
                f"Merge-group commit ancestry between {base_sha[:12]} and {head_sha[:12]} is missing locally; "
                "ensure checkout fetch-depth covers the full merge group."
            )
            return commits_by_target, errors

        rev_out = subprocess.check_output(
            ["git", "rev-list", "--reverse", f"{base_sha}..{head_sha}"],
            cwd=cwd,
            text=True,
        )
    except subprocess.CalledProcessError as exc:
        errors.append(f"Failed to enumerate merge-group commits {base_sha[:12]}..{head_sha[:12]}: {exc}")
        return commits_by_target, errors

    commits = [line.strip() for line in rev_out.splitlines() if line.strip()]
    if not commits:
        errors.append(
            f"No commits found in merge-group range {base_sha[:12]}..{head_sha[:12]}."
        )
        return commits_by_target, errors

    pr_labels_cache = {}
    for commit_sha in commits:
        commit_paths = diff_changed_paths(f"{commit_sha}^1", commit_sha, cwd=cwd)
        if not any(is_migration_sql_or_meta_path(p) for p in commit_paths):
            continue

        subject = subprocess.check_output(
            ["git", "show", "-s", "--format=%s", commit_sha],
            cwd=cwd,
            text=True,
        ).strip()

        pr_numbers = []
        subject_match = SUBJECT_PR_RE.search(subject)
        if subject_match:
            pr_numbers.append(int(subject_match.group(1)))
        elif commit_sha == head_sha or len(commits) == 1:
            ref_match = QUEUE_REF_PR_RE.search(merge_group_head_ref or "")
            if ref_match:
                pr_numbers.append(int(ref_match.group(1)))

        if not repo or not re.fullmatch(r"[\w.-]+/[\w.-]+", repo):
            errors.append(
                f"Merge-group commit {commit_sha[:12]} modifies database schemas/migrations, "
                "but GH_REPO / --repo is missing or invalid so source PR labels cannot be resolved."
            )
            continue

        if api_get is None:
            errors.append(
                f"Merge-group commit {commit_sha[:12]} modifies database schemas/migrations, "
                "but no GitHub API client is available to resolve source PR labels."
            )
            continue

        if not pr_numbers:
            try:
                associated = api_get(f"repos/{repo}/commits/{commit_sha}/pulls")
                pr_numbers = [
                    int(item["number"])
                    for item in (associated or [])
                    if isinstance(item, dict) and item.get("number")
                ]
            except Exception as exc:
                errors.append(
                    f"Merge-group commit {commit_sha[:12]} modifies database schemas/migrations, "
                    f"and resolving its source PR failed: {exc}"
                )
                continue

        if not pr_numbers:
            errors.append(
                f"Merge-group commit {commit_sha[:12]} ('{subject}') modifies database schemas/migrations, "
                "but no associated pull request number could be identified to inspect backport labels."
            )
            continue

        for pr_number in pr_numbers:
            if pr_number not in pr_labels_cache:
                try:
                    pr_data = api_get(f"repos/{repo}/pulls/{pr_number}")
                    pr_labels_cache[pr_number] = [
                        lbl["name"]
                        for lbl in (pr_data.get("labels") or [])
                        if isinstance(lbl, dict) and "name" in lbl
                    ]
                except Exception as exc:
                    errors.append(
                        f"Failed to fetch backport labels for PR #{pr_number} "
                        f"(merge-group commit {commit_sha[:12]}): {exc}"
                    )
                    continue

            pr_labels = pr_labels_cache[pr_number]
            targets, invalid_targets = extract_backport_labels(pr_labels)
            errors.extend(
                validate_ddl_backport_targets(
                    targets,
                    invalid_targets,
                    context_prefix=f"PR #{pr_number} ({commit_sha[:12]})",
                )
            )
            for target in targets:
                if (parse_release_line(target) or (0, 0)) >= MIN_MIGRATION_BACKPORT_LINE:
                    bucket = commits_by_target.setdefault(target, [])
                    if commit_sha not in bucket:
                        bucket.append(commit_sha)

    return commits_by_target, errors


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base_sha", help="Base commit SHA to diff against")
    parser.add_argument("head_sha", help="Head commit SHA to inspect")
    parser.add_argument(
        "--base-branch",
        default=os.environ.get("BASE_BRANCH", "main"),
        help="Target base branch (e.g. main or release/1.5)",
    )
    parser.add_argument(
        "--event-name",
        default=os.environ.get("EVENT_NAME", "pull_request"),
        help="GitHub event name (pull_request or merge_group)",
    )
    parser.add_argument(
        "--repo",
        default=os.environ.get("GH_REPO") or os.environ.get("GITHUB_REPOSITORY", ""),
        help="GitHub owner/repo (used on merge_group to query source PR labels)",
    )
    parser.add_argument(
        "--merge-group-head-ref",
        default=os.environ.get("MERGE_GROUP_HEAD_REF", ""),
        help="merge_group.head_ref (e.g. refs/heads/gh-readonly-queue/main/pr-123-sha)",
    )
    parser.add_argument(
        "--labels-json",
        default=os.environ.get("PR_LABELS_JSON", "[]"),
        help="JSON array of PR label names (pull_request events)",
    )
    args = parser.parse_args(argv)

    raw_labels = json.loads(args.labels_json or "[]") if (args.labels_json or "").strip() else []
    if raw_labels is None:
        raw_labels = []
    if not isinstance(raw_labels, list):
        raise ValueError("--labels-json must decode to a JSON array")

    changed = diff_changed_paths(args.base_sha, args.head_sha)
    normalized_base = args.base_branch.removeprefix("refs/heads/")
    has_sql_or_meta = any(is_migration_sql_or_meta_path(p) for p in changed)

    mg_commits_by_target = None
    mg_errors = []
    if args.event_name == "merge_group" and normalized_base == "main" and has_sql_or_meta:
        token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
        mg_commits_by_target, mg_errors = resolve_merge_group_backport_commits(
            args.base_sha,
            args.head_sha,
            repo=args.repo,
            merge_group_head_ref=args.merge_group_head_ref,
            api_get=lambda endpoint: github_api_get(endpoint, token=token),
        )

    decision, eval_errors = evaluate_pr_inputs(
        changed,
        base_branch=args.base_branch,
        labels=raw_labels,
        backport_commits_by_target=mg_commits_by_target,
    )
    errors = [*mg_errors, *eval_errors]

    for err in errors:
        print(f"::error::{err}", file=sys.stderr)
    if errors:
        return 1

    commits_json = json.dumps(decision["backport_commits_by_target"], separators=(",", ":"), sort_keys=True)
    print(f"should_run={'true' if decision['should_run'] else 'false'}")
    print(f"has_schema_or_sql_changes={'true' if decision['has_schema_or_sql_changes'] else 'false'}")
    print(f"has_migration_plumbing_changes={'true' if decision['has_migration_plumbing_changes'] else 'false'}")
    print(f"backport_targets={','.join(decision['backport_targets'])}")
    print(f"backport_commits_json={commits_json}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
