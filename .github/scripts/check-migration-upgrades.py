#!/usr/bin/env python3
"""Check Drizzle upgrade paths across release tracks without connecting to a DB.

Legacy timestamp-ordered migrations (<= HASH_TRACKED_MIGRATIONS_AFTER_WHEN, up
through platform-v1.3.81) obey Drizzle's timestamp comparison rule so historical
1.0-1.3 databases never replay old skipped-and-repaired entries. Hash-tracked
migrations (> HASH_TRACKED_MIGRATIONS_AFTER_WHEN, everything after platform-v1.3.81)
are tracked by unique SHA-256 SQL hash via
platform/backend/scripts/stage-pending-migrations.mjs before invoking
drizzle-kit migrate, allowing multiple active stable branches (e.g. release/1.3,
release/1.4, release/1.5) to receive different expand-only backports from main.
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
# Fixed one-time historical cutoff matching HASH_TRACKED_MIGRATIONS_AFTER_WHEN in
# stage-pending-migrations.mjs (0459_worthless_christian_walker on release/1.3 /
# platform-v1.3.81; never updated for future releases).
HASH_TRACKED_MIGRATIONS_AFTER_WHEN = 1788918138111
ALLOW_BREAKING_PATTERN = re.compile(
    r"--[ \t]*drizzle-migration-linter:[ \t]*allow-breaking\b",
    re.IGNORECASE,
)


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
    return [
        dict(
            entry,
            hash=hashlib.sha256(content).hexdigest(),
            allow_breaking=bool(
                ALLOW_BREAKING_PATTERN.search(content.decode("utf-8", errors="replace"))
            ),
        )
        for entry, content in zip(entries, contents)
    ]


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


def satisfied_target_hashes(target, repairs):
    hashes = {entry["hash"] for entry in target}
    by_tag = {entry["tag"]: entry for entry in target}
    for repair_tag, replacements in repairs.items():
        if repair_tag not in by_tag:
            continue
        for tag, expected_hash in replacements.items():
            original = by_tag.get(tag)
            if original and original["hash"] == expected_hash:
                hashes.add(expected_hash)
    return hashes


def same_track_immutability_errors(source, target):
    """Ensure already-landed migrations on the same branch preserve tag, idx, when, and SQL hash."""
    target_by_tag = {entry["tag"]: entry for entry in target}
    errors = []
    for pos, base_entry in enumerate(source):
        base_idx = base_entry.get("idx", pos)
        wt_entry = target_by_tag.get(base_entry["tag"])
        if wt_entry is None:
            errors.append(
                f"Existing migration {base_entry['tag']} was deleted or renamed; "
                "already-landed migrations are immutable"
            )
            continue
        wt_idx = wt_entry.get("idx", target.index(wt_entry))
        if wt_entry["hash"] != base_entry["hash"]:
            errors.append(
                f"Existing migration {base_entry['tag']} SQL was modified in-place; "
                "already-landed migrations are immutable"
            )
        if wt_entry["when"] != base_entry["when"] or wt_idx != base_idx:
            errors.append(
                f"Existing migration {base_entry['tag']} journal metadata (idx/when) was modified "
                f"({base_idx}@{base_entry['when']} -> {wt_idx}@{wt_entry['when']}); "
                "already-landed migrations are immutable"
            )
    return errors


def upgrade_errors(
    source,
    target,
    repairs,
    *,
    hash_tracked_after_when=HASH_TRACKED_MIGRATIONS_AFTER_WHEN,
    target_supports_set_migrations=True,
    carry_forward_superset_hashes=None,
    enforce_fork_gap_ceiling=False,
    enforce_same_track_immutability=False,
):
    high_water = max((entry["when"] for entry in source), default=-1)
    source_hashes = {entry["hash"] for entry in source}
    target_hashes = {entry["hash"] for entry in target}
    target_by_tag = {entry["tag"]: entry for entry in target}
    covered = set()
    errors = [
        *duplicate_hash_errors("Source", source),
        *duplicate_hash_errors("Target", target),
        *(same_track_immutability_errors(source, target) if enforce_same_track_immutability else []),
    ]

    for repair_tag, replacements in repairs.items():
        repair = target_by_tag.get(repair_tag)
        if not repair:
            errors.append(f"Unknown repair migration: {repair_tag}")
            continue
        repair_is_hash_tracked = (
            target_supports_set_migrations and repair["when"] > hash_tracked_after_when
        )
        for tag, expected_hash in replacements.items():
            original = target_by_tag.get(tag)
            if not original or original["hash"] != expected_hash:
                errors.append(f"{repair_tag}: repair coverage for {tag} does not match its SQL")
            elif repair["when"] <= original["when"]:
                errors.append(f"{repair_tag}: repair must be newer than {tag}")
            elif repair_is_hash_tracked or repair["when"] > high_water or repair["hash"] in source_hashes:
                covered.add(expected_hash)

    for entry in source:
        if entry["hash"] in target_hashes or entry["hash"] in covered:
            continue
        if (
            carry_forward_superset_hashes is not None
            and entry["when"] > hash_tracked_after_when
            and entry["hash"] in carry_forward_superset_hashes
        ):
            if entry.get("allow_breaking"):
                errors.append(
                    f"Source backport {entry['tag']} uses allow-breaking and cannot carry forward "
                    "into a newer stable branch that lacks it"
                )
            continue
        errors.append(f"Source migration {entry['tag']} has no SQL-equivalent migration in target")

    for entry in target:
        applied = entry["hash"] in source_hashes
        is_hash_tracked = (
            target_supports_set_migrations and entry["when"] > hash_tracked_after_when
        )
        if is_hash_tracked:
            if enforce_fork_gap_ceiling and entry["when"] <= high_water and not applied and entry["hash"] not in covered:
                errors.append(
                    f"Backport high-water timestamp ({high_water}) reaches or exceeds newer stable branch "
                    f"migration {entry['tag']} ({entry['when']}), which would skip it on pre-injection "
                    "releases of that line; run 'pnpm --dir backend db:backport-migration' for compact fork-gap timestamps"
                )
            # Hash-tracked migrations (> HASH_TRACKED_MIGRATIONS_AFTER_WHEN) are
            # selected by SHA-256 hash membership via stage-pending-migrations.mjs:
            # unapplied hashes below high_water are staged and executed, and
            # already-applied hashes above high_water are excluded so they never replay.
            continue
        if entry["when"] <= high_water and not applied and entry["hash"] not in covered:
            errors.append(f"Drizzle skips {entry['tag']} ({entry['when']} <= {high_water}); "
                          "add a newer idempotent repair and register its tested coverage")
        elif entry["when"] > high_water and applied:
            errors.append(f"Drizzle replays already-applied SQL in {entry['tag']}; "
                          "preserve migration timestamps when backporting")
    return errors


def check_upgrade(
    source_ref,
    target_ref,
    *,
    allow_carry_forward=False,
    main_hashes=None,
    enforce_same_track_immutability=False,
):
    target_supports_set = ref_has_path(target_ref, STAGE_SCRIPT)
    enforce_fork_gap = allow_carry_forward and source_ref == "WORKTREE" and target_ref.startswith("origin/release/")
    errors = upgrade_errors(
        load_history(source_ref),
        load_history(target_ref),
        load_repairs(target_ref),
        target_supports_set_migrations=target_supports_set,
        carry_forward_superset_hashes=main_hashes if allow_carry_forward else None,
        enforce_fork_gap_ceiling=enforce_fork_gap,
        enforce_same_track_immutability=enforce_same_track_immutability,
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
        # A backport must support upgrades within its own stable line, upgrades
        # from every older stable line, carry-forward upgrades into every newer
        # stable line, and final convergence onto main.
        line = (int(stable[1]), int(stable[2]))
        sorted_lines = sorted(stable_line_refs().items())
        older = [ref for version, ref in sorted_lines if version < line]
        newer = [ref for version, ref in sorted_lines if version > line]
        return [
            *[(ref, "WORKTREE", True, False) for ref in older],
            (f"origin/{base_branch}", "WORKTREE", False, True),
            *[("WORKTREE", ref, True, False) for ref in newer],
            ("WORKTREE", "origin/main", False, False),
        ]
    if base_branch != "main":
        raise ValueError(f"Unsupported release base branch: {base_branch}")
    return [
        ("origin/main", "WORKTREE", False, True),
        *[(ref, "WORKTREE", False, False) for _, ref in sorted(stable_line_refs().items())],
    ]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-branch", help="PR base or release branch; checks all supported upgrade paths")
    parser.add_argument("--source-ref", help="Source git ref (or WORKTREE)")
    parser.add_argument("--target-ref", default="WORKTREE", help="Target git ref (default: WORKTREE)")
    args = parser.parse_args()
    if bool(args.base_branch) == bool(args.source_ref):
        parser.error("provide exactly one of --base-branch or --source-ref")
    paths = (
        release_paths(args.base_branch)
        if args.base_branch
        else [(args.source_ref, args.target_ref, False, False)]
    )
    main_hashes = None
    if any(allow_cf for _, _, allow_cf, _ in paths):
        main_hashes = satisfied_target_hashes(load_history("origin/main"), load_repairs("origin/main"))
    results = [
        check_upgrade(
            source,
            target,
            allow_carry_forward=allow_cf,
            main_hashes=main_hashes,
            enforce_same_track_immutability=same_track,
        )
        for source, target, allow_cf, same_track in paths
    ]
    return 0 if all(results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
