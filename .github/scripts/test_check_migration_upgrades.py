"""Exercise upgrade decisions and the CLI against real temporary Git histories."""

import hashlib
import importlib.util
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("check-migration-upgrades.py").resolve()
SPEC = importlib.util.spec_from_file_location("check_migration_upgrades", SCRIPT)
checker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(checker)


def migration(tag, when, sql=None):
    return {"tag": tag, "when": when, "hash": hashlib.sha256((sql or tag).encode()).hexdigest()}


class UpgradeTest(unittest.TestCase):
    def setUp(self):
        self.common = migration("0000_common", 100)
        self.feature = migration("0001_feature", 200)
        self.backport = migration("0001_backport", 400, "backport")
        self.upstream = migration("0002_upstream", 300, "backport")
        self.repair = migration("0003_repair", 500)
        self.source = [self.common, self.backport]
        self.target = [self.common, self.feature, self.upstream]
        self.coverage = {self.repair["tag"]: {self.feature["tag"]: self.feature["hash"]}}

    def test_monotonic_tracks_can_still_skip_a_feature(self):
        errors = checker.upgrade_errors(self.source, self.target, {})
        self.assertEqual(len(errors), 1)
        self.assertIn("Drizzle skips 0001_feature", errors[0])

    def test_new_repair_covers_the_gap_and_renamed_backport_is_recognized(self):
        self.assertEqual(checker.upgrade_errors(self.source, self.target + [self.repair], self.coverage), [])

    def test_repair_below_source_watermark_does_not_cover_gap(self):
        source = self.source + [migration("later", 600)]
        target = self.target + [self.repair, source[-1]]
        errors = checker.upgrade_errors(source, target, self.coverage)
        self.assertTrue(any("skips 0001_feature" in error for error in errors))

    def test_previously_applied_repair_covers_gap(self):
        self.assertEqual(checker.upgrade_errors(self.source + [self.repair], self.target + [self.repair], self.coverage), [])

    def test_unapplied_hash_tracked_repair_below_source_high_water_does_not_mask_skipped_sql(self):
        cutoff = 1000
        common = migration("0000_common", 100)
        skipped_legacy = migration("0001_skipped_legacy", 200)
        applied_legacy = migration("0002_applied_legacy", 300)
        hash_tracked_repair = migration("0003_repair", 1200)
        later_backport = migration("0004_later_bp", 1500, "LATER_BP_SQL")
        coverage = {
            hash_tracked_repair["tag"]: {
                skipped_legacy["tag"]: skipped_legacy["hash"],
            }
        }

        # Source omitted both 0001_skipped_legacy and 0003_repair while advancing high_water to 1500:
        # unapplied 0003_repair (1200 <= 1500) must NOT suppress the skipped-migration check.
        source_without_repair = [common, applied_legacy, later_backport]
        target_history = [
            common,
            skipped_legacy,
            applied_legacy,
            hash_tracked_repair,
            later_backport,
        ]
        errors = checker.upgrade_errors(
            source_without_repair,
            target_history,
            coverage,
            hash_tracked_after_when=cutoff,
            target_supports_set_migrations=True,
        )
        self.assertTrue(any("skips 0001_skipped_legacy" in error for error in errors))

        # Once 0003_repair is actually present in source_hashes (or high_water < 1200), coverage holds.
        self.assertEqual(
            checker.upgrade_errors(
                [common, applied_legacy, hash_tracked_repair, later_backport],
                target_history,
                coverage,
                hash_tracked_after_when=cutoff,
                target_supports_set_migrations=True,
            ),
            [],
        )

    def test_changed_covered_sql_invalidates_repair(self):
        changed = dict(self.feature, hash="changed")
        errors = checker.upgrade_errors(self.source, [self.common, changed, self.upstream, self.repair], self.coverage)
        self.assertTrue(any("does not match its SQL" in error for error in errors))
        self.assertTrue(any("skips 0001_feature" in error for error in errors))

    def test_unknown_or_older_repair_fails(self):
        errors = checker.upgrade_errors(self.source, self.target, self.coverage)
        self.assertTrue(any("Unknown repair" in error for error in errors))
        older = dict(self.repair, when=150)
        errors = checker.upgrade_errors(self.source, self.target + [older], self.coverage)
        self.assertTrue(any("repair must be newer" in error for error in errors))

    def test_equal_timestamp_is_skipped(self):
        feature = dict(self.feature, when=self.backport["when"])
        self.assertTrue(any("skips 0001_feature" in error for error in checker.upgrade_errors(self.source, [self.common, feature, self.upstream], {})))

    def test_timestamp_change_that_replays_backport_fails(self):
        upstream = dict(self.upstream, when=450)
        errors = checker.upgrade_errors(self.source, [self.common, upstream], {})
        self.assertTrue(any("replays already-applied SQL" in error for error in errors))

    def test_missing_source_migration_fails(self):
        errors = checker.upgrade_errors(self.source, [self.common], {})
        self.assertTrue(any("no SQL-equivalent migration" in error for error in errors))

    def test_fresh_and_normal_incremental_upgrades_pass(self):
        self.assertEqual(checker.upgrade_errors([], self.target, {}), [])
        self.assertEqual(checker.upgrade_errors([self.common], self.target, {}), [])

    def test_hash_tracked_backport_allows_out_of_order_timestamps_when_sql_matches_target(self):
        cutoff = 1000
        cut = migration("0680_cut", cutoff)
        feat_a = migration("0681_feat_a", 1100)
        feat_b = migration("0682_feat_b", 1200)
        main_fix = migration("0683_fix", 1300, "SHARED_FIX_SQL")
        feat_c = migration("0684_feat_c", 1400)
        # Stable backported 0683_fix as 0681_fix at a later timestamp (1500 > 1400).
        stable_fix = migration("0681_fix", 1500, "SHARED_FIX_SQL")
        stable = [cut, stable_fix]
        main_history = [cut, feat_a, feat_b, main_fix, feat_c]
        self.assertEqual(
            checker.upgrade_errors(stable, main_history, {}, hash_tracked_after_when=cutoff),
            [],
        )
        # If target lacks stage-pending-migrations.mjs, the same backport still fails closed.
        errors = checker.upgrade_errors(
            stable,
            main_history,
            {},
            hash_tracked_after_when=cutoff,
            target_supports_set_migrations=False,
        )
        self.assertTrue(any("skips 0681_feat_a" in error for error in errors))

    def test_hash_tracked_backport_missing_from_main_or_on_incomplete_legacy_branch_fails(self):
        cutoff = 1000
        cut = migration("0680_cut", cutoff)
        legacy_missing_on_14 = migration("0679_legacy_timestamp_only", 950)
        main_fix = migration("0683_fix", 1300, "SHARED_FIX_SQL")
        stable_only = migration("0681_direct_to_stable", 1500, "NOT_ON_MAIN")

        # Direct migration on stable not on main fails subset rule.
        errors = checker.upgrade_errors(
            [cut, stable_only], [cut, main_fix], {}, hash_tracked_after_when=cutoff
        )
        self.assertTrue(any("no SQL-equivalent migration in target" in error for error in errors))

        # An older branch missing a legacy timestamp-ordered migration (<= cutoff) that takes a
        # newer backport advances high_water past 0679_legacy_timestamp_only and fails closed.
        old_branch_with_bp = [migration("0585_old", 800), migration("0586_bp", 1500, "SHARED_FIX_SQL")]
        main_with_pre = [migration("0585_old", 800), legacy_missing_on_14, cut, main_fix]
        errors = checker.upgrade_errors(
            old_branch_with_bp, main_with_pre, {}, hash_tracked_after_when=cutoff
        )
        self.assertTrue(any("skips 0679_legacy_timestamp_only" in error for error in errors))

    def test_duplicate_sql_hashes_in_journal_fail(self):
        dup_a = migration("0681_a", 1100, "IDENTICAL_SQL")
        dup_b = migration("0682_b", 1200, "IDENTICAL_SQL")
        errors = checker.upgrade_errors(
            [self.common], [self.common, dup_a, dup_b], {}, hash_tracked_after_when=100
        )
        self.assertTrue(any("duplicates the SQL hash of 0681_a" in error for error in errors))

    def test_different_backports_across_multiple_stable_lines_carry_forward_to_main(self):
        cutoff = 1000
        base_13 = migration("0459_cut_13", cutoff)
        feat_14 = migration("0500_feat_14", 2000)
        feat_15 = migration("0600_feat_15", 3000)
        feat_main = migration("0700_feat_main", 4000)

        # Three distinct expand-only fixes on main, backported to different stable lines:
        # - fix_13 only on 1.3 (fork-gap timestamp 1001 < 2000)
        # - fix_14 only on 1.4 (fork-gap timestamp 2001 < 3000)
        # - fix_15 only on 1.5 (fork-gap timestamp 3001 < 4000)
        # - fix_shared on 1.3, 1.4, and 1.5
        main_history = [
            base_13,
            feat_14,
            feat_15,
            feat_main,
            migration("0701_fix_13", 4100, "EXPAND_ONLY_13"),
            migration("0702_fix_14", 4200, "EXPAND_ONLY_14"),
            migration("0703_fix_15", 4300, "EXPAND_ONLY_15"),
            migration("0704_fix_shared", 4400, "EXPAND_ONLY_SHARED"),
        ]
        main_hashes = checker.satisfied_target_hashes(main_history, {})

        rel_13 = [
            base_13,
            migration("0460_fix_13", 1001, "EXPAND_ONLY_13"),
            migration("0461_fix_shared", 1002, "EXPAND_ONLY_SHARED"),
        ]
        rel_14 = [
            base_13,
            feat_14,
            migration("0501_fix_14", 2001, "EXPAND_ONLY_14"),
            migration("0502_fix_shared", 2002, "EXPAND_ONLY_SHARED"),
        ]
        rel_15 = [
            base_13,
            feat_14,
            feat_15,
            migration("0601_fix_15", 3001, "EXPAND_ONLY_15"),
            migration("0602_fix_shared", 3002, "EXPAND_ONLY_SHARED"),
        ]

        # Every cross-stable hop (1.3->1.4, 1.3->1.5, 1.4->1.5) and every -> main hop passes!
        for src, dst in [(rel_13, rel_14), (rel_13, rel_15), (rel_14, rel_15)]:
            self.assertEqual(
                checker.upgrade_errors(
                    src,
                    dst,
                    {},
                    hash_tracked_after_when=cutoff,
                    carry_forward_superset_hashes=main_hashes,
                ),
                [],
            )
        for src in (rel_13, rel_14, rel_15):
            self.assertEqual(
                checker.upgrade_errors(src, main_history, {}, hash_tracked_after_when=cutoff),
                [],
            )

        # Thanks to fork-gap timestamps (1002 < 2000), upgrading 1.3 -> an un-injected 1.4
        # baseline ([base_13, feat_14] without stage-pending-migrations.mjs) ALSO passes!
        self.assertEqual(
            checker.upgrade_errors(
                rel_13,
                [base_13, feat_14],
                {},
                hash_tracked_after_when=cutoff,
                target_supports_set_migrations=False,
                carry_forward_superset_hashes=main_hashes,
            ),
            [],
        )

        # An allow-breaking backport on 1.3 CANNOT carry forward past a 1.4 branch lacking it.
        breaking_sql = "-- drizzle-migration-linter: allow-breaking\nDROP TABLE old_t;"
        breaking_13 = [
            base_13,
            dict(migration("0460_break", 1001, breaking_sql), allow_breaking=True),
        ]
        main_with_breaking = [*main_history, dict(migration("0705_break", 4500, breaking_sql), allow_breaking=True)]
        errors = checker.upgrade_errors(
            breaking_13,
            rel_14,
            {},
            hash_tracked_after_when=cutoff,
            carry_forward_superset_hashes=checker.satisfied_target_hashes(main_with_breaking, {}),
        )
        self.assertTrue(any("allow-breaking" in error for error in errors))

        # A manual non-compact timestamp on 1.3 (2500 >= 2000) that exceeds 1.4's first
        # divergent migration fails when enforce_fork_gap_ceiling=True even if 1.4 has stage script.
        non_compact_13 = [
            base_13,
            migration("0460_fix_13_bad_ts", 2500, "EXPAND_ONLY_13"),
        ]
        gap_errors = checker.upgrade_errors(
            non_compact_13,
            rel_14,
            {},
            hash_tracked_after_when=cutoff,
            carry_forward_superset_hashes=main_hashes,
            enforce_fork_gap_ceiling=True,
        )
        self.assertTrue(any("compact fork-gap timestamps" in error for error in gap_errors))

    def test_hash_tracking_cutoff_constant_matches_stage_pending_migrations_mjs(self):
        repo_root = SCRIPT.resolve().parents[2]
        stage_source = (repo_root / checker.STAGE_SCRIPT).read_text()
        self.assertIn(
            f"export const HASH_TRACKED_MIGRATIONS_AFTER_WHEN = {checker.HASH_TRACKED_MIGRATIONS_AFTER_WHEN};",
            stage_source,
        )

    def test_same_track_immutability_rejects_timestamp_idx_and_sql_edits_to_landed_migrations(self):
        cutoff = 1000
        base = [
            dict(migration("0680_cut", cutoff), idx=0),
            dict(migration("0681_post_cutoff", 1500, "CREATE TABLE t (id text);"), idx=1),
        ]
        # Appending a new migration passes same-track immutability
        appended = [*base, dict(migration("0682_new", 1600, "CREATE TABLE t2 (id text);"), idx=2)]
        self.assertEqual(
            checker.upgrade_errors(
                base,
                appended,
                {},
                hash_tracked_after_when=cutoff,
                enforce_same_track_immutability=True,
            ),
            [],
        )

        # Changing only `when` on an already-landed post-cutoff migration fails!
        ts_edited = [
            base[0],
            dict(base[1], when=1550),
        ]
        ts_errors = checker.upgrade_errors(
            base,
            ts_edited,
            {},
            hash_tracked_after_when=cutoff,
            enforce_same_track_immutability=True,
        )
        self.assertTrue(any("journal metadata (idx/when) was modified" in e for e in ts_errors))

        # Changing `idx` or deleting/renaming a landed entry also fails!
        idx_edited = [base[0], dict(base[1], idx=5)]
        idx_errors = checker.upgrade_errors(
            base,
            idx_edited,
            {},
            hash_tracked_after_when=cutoff,
            enforce_same_track_immutability=True,
        )
        self.assertTrue(any("journal metadata (idx/when) was modified" in e for e in idx_errors))

        renamed = [base[0], dict(base[1], tag="0681_renamed")]
        rename_errors = checker.upgrade_errors(
            base,
            renamed,
            {},
            hash_tracked_after_when=cutoff,
            enforce_same_track_immutability=True,
        )
        self.assertTrue(any("was deleted or renamed" in e for e in rename_errors))


class CliTest(unittest.TestCase):
    def test_release_track_checks_fail_before_repair_and_pass_after(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            folder = root / checker.MIGRATIONS
            (folder / "meta").mkdir(parents=True)

            def git(*args):
                return subprocess.check_output(["git", "-C", directory, *args], stderr=subprocess.STDOUT)

            def history(entries):
                (folder / "meta/_journal.json").write_text(json.dumps({"entries": entries}))
                for entry in entries:
                    (folder / (entry["tag"] + ".sql")).write_text(entry["tag"])

            def run(*args):
                return subprocess.run(["python3", str(SCRIPT), *args], cwd=root / "platform", capture_output=True, text=True)

            git("init", "-q")
            git("config", "user.email", "test@example.com")
            git("config", "user.name", "Test")
            common = {"tag": "common", "when": 100}
            backport = {"tag": "backport", "when": 400}
            feature = {"tag": "feature", "when": 200}
            repair = {"tag": "repair", "when": 500}
            history([common, backport])
            git("add", ".")
            git("commit", "-qm", "stable")
            git("update-ref", "refs/remotes/origin/release/1.3", "HEAD")
            history([common, feature, backport])
            git("add", ".")
            git("commit", "-qm", "main")
            git("update-ref", "refs/remotes/origin/main", "HEAD")
            result = run("--base-branch", "main")
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn("Drizzle skips feature", result.stdout)
            history([common, feature, backport, repair])
            (folder / "upgrade-repairs.json").write_text(json.dumps({"repair": {"feature": hashlib.sha256(b"feature").hexdigest()}}))
            result = run("--base-branch", "main")
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            git("add", ".")
            git("commit", "-qm", "repair")
            git("update-ref", "refs/remotes/origin/main", "HEAD")
            git("checkout", "--detach", "origin/release/1.3")
            # The same valid stable worktree fails if a workflow selects main
            # mode: stable intentionally omits main-only migration history.
            result = run("--base-branch", "main")
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            self.assertIn("Source migration feature", result.stdout)
            result = run("--base-branch", "release/1.3")
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn("WORKTREE -> origin/main", result.stdout)
            result = run("--source-ref", "missing-ref")
            self.assertNotEqual(result.returncode, 0)
            git("update-ref", "-d", "refs/remotes/origin/release/1.3")
            result = run("--base-branch", "main")
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("No stable release refs", result.stderr)

    def test_release_line_checks_upgrades_from_each_older_line(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            folder = root / checker.MIGRATIONS
            (folder / "meta").mkdir(parents=True)

            def git(*args):
                return subprocess.check_output(["git", "-C", directory, *args], stderr=subprocess.STDOUT)

            def commit(entries, *refs):
                (folder / "meta/_journal.json").write_text(json.dumps({"entries": entries}))
                for entry in entries:
                    (folder / (entry["tag"] + ".sql")).write_text(entry["tag"])
                git("add", ".")
                git("commit", "-qm", "history")
                for ref in refs:
                    git("update-ref", f"refs/remotes/origin/{ref}", "HEAD")

            def run():
                return subprocess.run(
                    ["python3", str(SCRIPT), "--base-branch", "release/1.4"],
                    cwd=root / "platform", capture_output=True, text=True,
                )

            git("init", "-q")
            git("config", "user.email", "test@example.com")
            git("config", "user.name", "Test")
            common = {"tag": "common", "when": 100}
            backport = {"tag": "backport", "when": 400}
            commit([common, backport], "release/1.3")
            # release/1.4 was cut without 1.3's backport: 1.3 installations
            # would keep a migration 1.4 never ran.
            commit([common, {"tag": "feature", "when": 200}], "release/1.4", "main", "release/1.5")
            result = run()
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            self.assertIn("Migration upgrade: origin/release/1.3 -> WORKTREE", result.stdout)
            self.assertIn("Source migration backport", result.stdout)
            self.assertIn("Migration upgrade: WORKTREE -> origin/release/1.5", result.stdout)

            commit([common, backport, {"tag": "feature", "when": 500}], "release/1.4", "release/1.5", "main")
            result = run()
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn("Migration upgrade: origin/release/1.3 -> WORKTREE", result.stdout)
            self.assertIn("Migration upgrade: WORKTREE -> origin/release/1.5", result.stdout)

            # Mutating only the timestamp of an already-landed entry on release/1.4 fails CLI check!
            (folder / "meta/_journal.json").write_text(
                json.dumps({"entries": [common, backport, {"tag": "feature", "when": 555}]})
            )
            result = run()
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            self.assertIn("journal metadata (idx/when) was modified", result.stdout)


if __name__ == "__main__":
    unittest.main()
