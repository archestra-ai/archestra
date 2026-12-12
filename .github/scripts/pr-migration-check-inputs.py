#!/usr/bin/env python3
"""Classify PR / merge-group database migration scope and enforce fast backport label rules.

Runs in the lightweight `detect` job of `.github/workflows/database-migration-checks.yml`
before allocating a PostgreSQL service container or installing workspace dependencies:

1. Determines whether the diff between `base_sha` and `head_sha` touches database
   schemas, Drizzle SQL migrations/metadata, or migration runtime/CI tooling.
2. On `pull_request` events targeting `main`, validates backport label invariants
   immediately (within seconds, before merge or queue entry):
   - A PR touching database schemas or Drizzle SQL migrations/metadata that carries
     any `backport release/X.Y` label MUST also carry `backport-migrations`, and
     every target `release/X.Y` must be `>= release/1.3`.
   - A PR carrying `backport-migrations` MUST also carry at least one
     `backport release/X.Y` target label.
3. Emits `should_run=true|false` and `backport_targets=release/X.Y,...` lines for
   `$GITHUB_OUTPUT`.
"""

import argparse
import json
import os
import re
import subprocess
import sys

BACKPORT_LABEL_PREFIX = "backport "
BACKPORT_MIGRATIONS_LABEL = "backport-migrations"
MIN_MIGRATION_BACKPORT_LINE = (1, 3)

SCHEMA_PREFIX = "platform/backend/src/database/schemas/"
MIGRATIONS_PREFIX = "platform/backend/src/database/migrations/"

MIGRATION_PLUMBING_EXACT = {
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


def parse_release_line(branch):
    match = re.fullmatch(r"release/(\d+)\.(\d+)", branch)
    if not match:
        return None
    return (int(match.group(1)), int(match.group(2)))


def is_schema_or_migration_ddl_path(path):
    if path.startswith(SCHEMA_PREFIX):
        return True
    if path.startswith(MIGRATIONS_PREFIX):
        # Documentation-only edits to migrations/README.md are not DDL/schema changes.
        if path == f"{MIGRATIONS_PREFIX}README.md":
            return False
        return True
    return False


def is_migration_plumbing_path(path):
    return path in MIGRATION_PLUMBING_EXACT


def extract_backport_labels(labels):
    targets = []
    seen = set()
    has_opt_in = False
    invalid_targets = []

    for raw in labels:
        label = str(raw).strip()
        if label == BACKPORT_MIGRATIONS_LABEL:
            has_opt_in = True
        elif label.startswith(BACKPORT_LABEL_PREFIX):
            target = label[len(BACKPORT_LABEL_PREFIX):].strip()
            line = parse_release_line(target)
            if line is None:
                invalid_targets.append(target)
            elif target not in seen:
                seen.add(target)
                targets.append(target)

    targets.sort(key=lambda branch: parse_release_line(branch) or (0, 0))
    return targets, has_opt_in, invalid_targets


def evaluate_pr_inputs(changed_paths, *, base_branch="main", labels=()):
    """Classify changed paths and PR labels, returning `(decision_dict, error_list)`."""
    has_ddl = any(is_schema_or_migration_ddl_path(p) for p in changed_paths)
    has_plumbing = any(is_migration_plumbing_path(p) for p in changed_paths)
    targets, has_opt_in, invalid_targets = extract_backport_labels(labels)
    errors = []

    normalized_base = base_branch.removeprefix("refs/heads/")

    if invalid_targets:
        errors.append(
            f"Invalid backport target label(s): {', '.join(invalid_targets)} "
            "(expected 'backport release/X.Y')."
        )

    if has_opt_in and not targets and normalized_base == "main":
        errors.append(
            f"Label '{BACKPORT_MIGRATIONS_LABEL}' is present without any 'backport release/X.Y' target label. "
            f"Add the target 'backport release/X.Y' label or remove '{BACKPORT_MIGRATIONS_LABEL}'."
        )

    if normalized_base == "main" and has_ddl and targets:
        unsupported = [
            target
            for target in targets
            if (parse_release_line(target) or (0, 0)) < MIN_MIGRATION_BACKPORT_LINE
        ]
        if unsupported:
            min_str = f"release/{MIN_MIGRATION_BACKPORT_LINE[0]}.{MIN_MIGRATION_BACKPORT_LINE[1]}"
            errors.append(
                f"PR modifies database schemas/migrations and requests backport to {', '.join(unsupported)}, "
                f"which predates the Drizzle migration-backport floor ({min_str}+)."
            )
        if not has_opt_in:
            target_labels = ", ".join(f"'backport {t}'" for t in targets)
            errors.append(
                f"PR modifies database schemas/migrations and carries {target_labels}, "
                f"but is missing the explicit '{BACKPORT_MIGRATIONS_LABEL}' opt-in label. "
                f"Add '{BACKPORT_MIGRATIONS_LABEL}' so CI can simulate and verify the SQL backport before merge, "
                "or remove the backport label(s) if this schema change is intended for main only."
            )

    if normalized_base.startswith("release/"):
        base_line = parse_release_line(normalized_base)
        if base_line is not None and base_line < MIN_MIGRATION_BACKPORT_LINE and has_ddl:
            min_str = f"release/{MIN_MIGRATION_BACKPORT_LINE[0]}.{MIN_MIGRATION_BACKPORT_LINE[1]}"
            errors.append(
                f"PR targets {normalized_base} with database schema/migration changes, "
                f"but migration backports are only supported on {min_str}+."
            )

    should_run = bool(has_ddl or has_plumbing or (has_opt_in and targets))
    return (
        {
            "should_run": should_run,
            "has_schema_or_sql_changes": has_ddl,
            "has_migration_plumbing_changes": has_plumbing,
            "backport_targets": targets if (normalized_base == "main" and has_ddl) else [],
        },
        errors,
    )


def diff_changed_paths(base_sha, head_sha):
    output = subprocess.check_output(
        ["git", "diff", "--no-renames", "--name-only", "-z", base_sha, head_sha]
    ).decode("utf-8", errors="surrogateescape")
    return [path for path in output.split("\0") if path]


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
        "--labels-json",
        default=os.environ.get("PR_LABELS_JSON", "[]"),
        help="JSON array of PR label names",
    )
    args = parser.parse_args(argv)

    raw_labels = json.loads(args.labels_json or "[]") if (args.labels_json or "").strip() else []
    if raw_labels is None:
        raw_labels = []
    if not isinstance(raw_labels, list):
        raise ValueError("--labels-json must decode to a JSON array")

    changed = diff_changed_paths(args.base_sha, args.head_sha)
    decision, errors = evaluate_pr_inputs(
        changed,
        base_branch=args.base_branch,
        labels=raw_labels,
    )

    for err in errors:
        print(f"::error::{err}", file=sys.stderr)
    if errors:
        return 1

    print(f"should_run={'true' if decision['should_run'] else 'false'}")
    print(f"has_schema_or_sql_changes={'true' if decision['has_schema_or_sql_changes'] else 'false'}")
    print(f"has_migration_plumbing_changes={'true' if decision['has_migration_plumbing_changes'] else 'false'}")
    print(f"backport_targets={','.join(decision['backport_targets'])}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
