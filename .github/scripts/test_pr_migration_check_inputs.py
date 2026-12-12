"""Unit tests for .github/scripts/pr-migration-check-inputs.py."""

import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("pr-migration-check-inputs.py").resolve()
SPEC = importlib.util.spec_from_file_location("pr_migration_check_inputs", SCRIPT)
inputs = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(inputs)


class PrMigrationCheckInputsTests(unittest.TestCase):
    def test_unrelated_changes_skip_without_errors(self):
        decision, errors = inputs.evaluate_pr_inputs(
            [
                "platform/frontend/src/app/page.tsx",
                "platform/backend/src/routes/agent.ts",
                "docs/pages/setup.md",
                "platform/backend/src/database/migrations/README.md",
            ],
            base_branch="main",
            labels=["backport release/1.5"],
        )
        self.assertEqual(errors, [])
        self.assertFalse(decision["should_run"])
        self.assertEqual(decision["backport_targets"], [])

    def test_main_sql_or_schema_change_without_backport_labels_runs_validation(self):
        for path in (
            "platform/backend/src/database/migrations/0683_add_col.sql",
            "platform/backend/src/database/migrations/meta/_journal.json",
            "platform/backend/src/database/schemas/organization.ts",
        ):
            with self.subTest(path=path):
                decision, errors = inputs.evaluate_pr_inputs([path], base_branch="main", labels=[])
                self.assertEqual(errors, [])
                self.assertTrue(decision["should_run"])
                self.assertTrue(decision["has_schema_or_sql_changes"])
                self.assertEqual(decision["backport_targets"], [])

    def test_main_sql_change_with_backport_label_requires_backport_migrations_opt_in(self):
        decision, errors = inputs.evaluate_pr_inputs(
            ["platform/backend/src/database/migrations/0683_add_col.sql"],
            base_branch="main",
            labels=["backport release/1.5"],
        )
        self.assertTrue(decision["should_run"])
        self.assertEqual(len(errors), 1)
        self.assertIn("backport-migrations", errors[0])

    def test_main_sql_change_with_backport_and_opt_in_emits_sorted_targets(self):
        decision, errors = inputs.evaluate_pr_inputs(
            [
                "platform/backend/src/database/schemas/organization.ts",
                "platform/backend/src/database/migrations/0683_add_col.sql",
            ],
            base_branch="refs/heads/main",
            labels=["backport release/1.5", "backport-migrations", "backport release/1.3", "backport release/1.4"],
        )
        self.assertEqual(errors, [])
        self.assertTrue(decision["should_run"])
        self.assertEqual(
            decision["backport_targets"],
            ["release/1.3", "release/1.4", "release/1.5"],
        )

    def test_pre_13_backport_with_sql_changes_is_rejected_on_main_and_release_branch(self):
        _, main_errors = inputs.evaluate_pr_inputs(
            ["platform/backend/src/database/migrations/0683_add_col.sql"],
            base_branch="main",
            labels=["backport release/1.2", "backport-migrations"],
        )
        self.assertTrue(any("release/1.3+" in err for err in main_errors))

        _, release_errors = inputs.evaluate_pr_inputs(
            ["platform/backend/src/database/migrations/0400_add_col.sql"],
            base_branch="release/1.2",
            labels=[],
        )
        self.assertTrue(any("release/1.3+" in err for err in release_errors))

    def test_orphan_backport_migrations_label_without_target_fails(self):
        _, errors = inputs.evaluate_pr_inputs(
            ["platform/backend/src/database/migrations/0683_add_col.sql"],
            base_branch="main",
            labels=["backport-migrations"],
        )
        self.assertEqual(len(errors), 1)
        self.assertIn("without any 'backport release/X.Y'", errors[0])

    def test_tooling_injection_pr_can_carry_backport_label_without_opt_in(self):
        decision, errors = inputs.evaluate_pr_inputs(
            [
                "platform/backend/scripts/stage-pending-migrations.mjs",
                "platform/backend/scripts/backport-migration.mjs",
            ],
            base_branch="main",
            labels=["backport release/1.5"],
        )
        self.assertEqual(errors, [])
        self.assertTrue(decision["should_run"])
        self.assertFalse(decision["has_schema_or_sql_changes"])
        self.assertTrue(decision["has_migration_plumbing_changes"])
        self.assertEqual(decision["backport_targets"], [])

    def test_release_branch_backport_pr_with_sql_runs_validation(self):
        decision, errors = inputs.evaluate_pr_inputs(
            [
                "platform/backend/src/database/schemas/organization.ts",
                "platform/backend/src/database/migrations/0679_add_col.sql",
                "platform/backend/src/database/migrations/meta/_journal.json",
            ],
            base_branch="release/1.5",
            labels=[],
        )
        self.assertEqual(errors, [])
        self.assertTrue(decision["should_run"])
        self.assertTrue(decision["has_schema_or_sql_changes"])

    def test_cli_reads_git_diff_and_prints_github_outputs(self):
        with tempfile.TemporaryDirectory() as directory:
            def git(*args):
                return subprocess.check_output(
                    ["git", *args], cwd=directory, stderr=subprocess.DEVNULL
                ).decode().strip()

            git("init", "-q")
            git("config", "user.name", "CI test")
            git("config", "user.email", "test@example.invalid")
            root = Path(directory)
            mig = root / "platform/backend/src/database/migrations"
            mig.mkdir(parents=True)
            (mig / "0000_init.sql").write_text("SELECT 1;\n")
            git("add", ".")
            git("commit", "-qm", "base")
            base = git("rev-parse", "HEAD")

            (mig / "0001_next.sql").write_text("SELECT 2;\n")
            git("add", ".")
            git("commit", "-qm", "add sql")
            head = git("rev-parse", "HEAD")

            ok = subprocess.run(
                [
                    "python3",
                    str(SCRIPT),
                    base,
                    head,
                    "--base-branch",
                    "main",
                    "--labels-json",
                    '["backport release/1.5", "backport-migrations"]',
                ],
                cwd=directory,
                capture_output=True,
                text=True,
            )
            self.assertEqual(ok.returncode, 0, ok.stderr)
            self.assertEqual(
                ok.stdout.splitlines(),
                [
                    "should_run=true",
                    "has_schema_or_sql_changes=true",
                    "has_migration_plumbing_changes=false",
                    "backport_targets=release/1.5",
                ],
            )

            missing_opt_in = subprocess.run(
                [
                    "python3",
                    str(SCRIPT),
                    base,
                    head,
                    "--base-branch",
                    "main",
                    "--labels-json",
                    '["backport release/1.5"]',
                ],
                cwd=directory,
                capture_output=True,
                text=True,
            )
            self.assertEqual(missing_opt_in.returncode, 1)
            self.assertIn("backport-migrations", missing_opt_in.stderr)


if __name__ == "__main__":
    unittest.main()
