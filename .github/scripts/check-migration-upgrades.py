#!/usr/bin/env python3
"""Check Drizzle upgrade paths across release tracks without connecting to a DB.

Pre-epoch migrations (<= SET_BASED_MIGRATION_EPOCH_WHEN) obey Drizzle's timestamp
high-water-mark rule so legacy 1.2/1.3/1.4 databases never replay historical
skipped-and-repaired entries. Post-epoch migrations (> SET_BASED_MIGRATION_EPOCH_WHEN,
starting with release/1.5) are tracked by unique SHA-256 SQL hash via
platform/backend/scripts/stage-pending-migrations.mjs before invoking drizzle-kit migrate.
"""

import argparse
import hashlib
import io
import json
import re
import subprocess
from pathlib import Path

MIGRATIONS = "platform/backend/src/database/migrations"
STAGE_SCRIPT = "platform/backend/scripts/stage-pending-migrations.mjs"
# Matches SET_BASED_MIGRATION_EPOCH_WHEN in stage-pending-migrations.mjs (0678_index-secret-foreign-keys).
SET_BASED_MIGRATION_EPOCH_WHEN = 1796570404422


def git(*args):
    return subprocess.check_output(["git", *args])


def read_file(ref, name):
    relative = f"{MIGRATIONS}/{name}"
    if ref == "WORKTREE":
        root = Path(git("rev-parse", "--show-toplevel").decode().strip())
        return (root / relative).read_bytes()
    return git("show", f"{ref}:{relative}")


def ref_has_path(ref, repo_relative_path):
    if ref == "WORKTREE":
        root = Path(git("rev-parse", "--show-toplevel").decode().strip())
        return (root / repo_relative_path).exists()
    return bool(git("ls-tree", "--full-tree", "--name-only", ref, repo_relative_path).strip())


def load_history(ref):
    entries = json.loads(read_file(ref, "meta/_journal.json"))["entries"]
    if ref == "WORKTREE":
        root = Path(git("rev-parse", "--show-toplevel").decode().strip()) / MIGRATIONS
        contents = [(root / (entry["tag"] + ".sql")).read_bytes() for entry in entries]
    else:
        # Read blobs in one Git process: migration histories contain hundreds of
        # files, and snapshots are much larger than the SQL we need here.
        requests = "".join(f"{ref}:{MIGRATIONS}/{entry['tag']}.sql\n" for entry in entries)
        output = subprocess.check_output(["git", "cat-file", "--batch"], input=requests.encode())
        stream = io.BytesIO(output)
        contents = []
        for entry in entries:
            header = stream.readline().split()
            if len(header) != 3 or header[1] != b"blob":
                raise ValueError(f"Cannot read {ref}:{entry['tag']}.sql")
            contents.append(stream.read(int(header[2])))
            if stream.read(1) != b"\n":
                raise ValueError("Invalid git cat-file response")
    return [dict(entry, hash=hashlib.sha256(content).hexdigest())
            for entry, content in zip(entries, contents)]


def load_repairs(ref):
    # Older releases predate this manifest. Only absence is allowed; malformed
    # JSON, unknown refs, and other read failures must still fail the check.
    if not ref_has_path(ref, f"{MIGRATIONS}/upgrade-repairs.json"):
        return {}
    return json.loads(read_file(ref, "upgrade-repairs.json"))


def duplicate_hash_errors(label, history):
    seen = {}
    errors = []
    for entry in history:
        previous_tag = seen.get(entry["hash"])
        if previous_tag is not None:
            errors.append(
                f"{label} migration {entry['tag']} duplicates the SQL hash of {previous_tag}; "
                "each migration must have distinct SQL bytes for hash-set tracking"
            )
        else:
            seen[entry["hash"]] = entry["tag"]
    return errors


def upgrade_errors(
    source,
    target,
    repairs,
    *,
    epoch_when=SET_BASED_MIGRATION_EPOCH_WHEN,
    target_supports_set_migrations=True,
):
    high_water = max((entry["when"] for entry in source), default=-1)
    source_hashes = {entry["hash"] for entry in source}
    target_hashes = {entry["hash"] for entry in target}
    target_by_tag = {entry["tag"]: entry for entry in target}
    covered = set()
    errors = [
        *duplicate_hash_errors("Source", source),
        *duplicate_hash_errors("Target", target),
    ]

    for repair_tag, replacements in repairs.items():
        repair = target_by_tag.get(repair_tag)
        if not repair:
            errors.append(f"Unknown repair migration: {repair_tag}")
            continue
        repair_post_epoch = target_supports_set_migrations and repair["when"] > epoch_when
        for tag, expected_hash in replacements.items():
            original = target_by_tag.get(tag)
            if not original or original["hash"] != expected_hash:
                errors.append(f"{repair_tag}: repair coverage for {tag} does not match its SQL")
            elif repair["when"] <= original["when"]:
                errors.append(f"{repair_tag}: repair must be newer than {tag}")
            elif repair_post_epoch or repair["when"] > high_water or repair["hash"] in source_hashes:
                covered.add(expected_hash)

    for entry in source:
        if entry["hash"] not in target_hashes and entry["hash"] not in covered:
            errors.append(f"Source migration {entry['tag']} has no SQL-equivalent migration in target")

    for entry in target:
        applied = entry["hash"] in source_hashes
        is_post_epoch = target_supports_set_migrations and entry["when"] > epoch_when
        if is_post_epoch:
            # Post-epoch migrations are selected by hash membership via
            # stage-pending-migrations.mjs: unapplied hashes below high_water are
            # staged and executed, and already-applied hashes above high_water
            # are excluded so they never replay.
            continue
        if entry["when"] <= high_water and not applied and entry["hash"] not in covered:
            errors.append(f"Drizzle skips {entry['tag']} ({entry['when']} <= {high_water}); "
                          "add a newer idempotent repair and register its tested coverage")
        elif entry["when"] > high_water and applied:
            errors.append(f"Drizzle replays already-applied SQL in {entry['tag']}; "
                          "preserve migration timestamps when backporting")
    return errors


def check_upgrade(source_ref, target_ref):
    target_supports_set = ref_has_path(target_ref, STAGE_SCRIPT)
    errors = upgrade_errors(
        load_history(source_ref),
        load_history(target_ref),
        load_repairs(target_ref),
        target_supports_set_migrations=target_supports_set,
    )
    print(f"Migration upgrade: {source_ref} -> {target_ref}")
    for error in errors:
        print(f"  ERROR: {error}")
    if not errors:
        print("  All required migrations are applied or covered by an eligible repair.")
    return not errors


def stable_line_refs():
    """Fetched origin/release/X.Y refs, keyed by their (X, Y) line."""
    refs = git("for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/release/").decode().splitlines()
    lines = {}
    for ref in refs:
        match = re.fullmatch(r"origin/release/(\d+)\.(\d+)", ref)
        if match:
            lines[(int(match[1]), int(match[2]))] = ref
    if not lines:
        raise ValueError("No stable release refs found; fetch origin release/* before checking upgrades")
    return lines


def release_paths(base_branch):
    stable = re.fullmatch(r"release/(\d+)\.(\d+)", base_branch)
    if stable:
        # A backport must support both upgrades within stable and a subsequent
        # move to main. Land any required forward repair on main first. Every
        # older line must also upgrade to this one: a new line's X.Y.0 is the
        # first release its previous line's installations move to.
        line = (int(stable[1]), int(stable[2]))
        older = [ref for version, ref in sorted(stable_line_refs().items()) if version < line]
        return [
            *[(ref, "WORKTREE") for ref in older],
            (f"origin/{base_branch}", "WORKTREE"),
            ("WORKTREE", "origin/main"),
        ]
    if base_branch != "main":
        raise ValueError(f"Unsupported release base branch: {base_branch}")
    return [("origin/main", "WORKTREE"), *[(ref, "WORKTREE") for ref in stable_line_refs().values()]]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-branch", help="PR base or release branch; checks all supported upgrade paths")
    parser.add_argument("--source-ref", help="Source git ref (or WORKTREE)")
    parser.add_argument("--target-ref", default="WORKTREE", help="Target git ref (default: WORKTREE)")
    args = parser.parse_args()
    if bool(args.base_branch) == bool(args.source_ref):
        parser.error("provide exactly one of --base-branch or --source-ref")
    paths = release_paths(args.base_branch) if args.base_branch else [(args.source_ref, args.target_ref)]
    results = [check_upgrade(source, target) for source, target in paths]
    return 0 if all(results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
