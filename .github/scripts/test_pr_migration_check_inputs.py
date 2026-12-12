"""Unit tests for .github/scripts/pr-migration-check-inputs.py."""

import importlib.util
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import subprocess
import tempfile
import threading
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

    def test_upgrade_repairs_manifest_runs_plumbing_validation_without_sql_backport_sim(self):
        decision, errors = inputs.evaluate_pr_inputs(
            ["platform/backend/src/database/migrations/upgrade-repairs.json"],
            base_branch="main",
            labels=["backport release/1.5"],
        )
        self.assertEqual(errors, [])
        self.assertTrue(decision["should_run"])
        self.assertFalse(decision["has_schema_or_sql_changes"])
        self.assertTrue(decision["has_migration_plumbing_changes"])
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

    def test_main_sql_change_with_backport_labels_emits_sorted_targets_without_extra_label(self):
        decision, errors = inputs.evaluate_pr_inputs(
            [
                "platform/backend/src/database/schemas/organization.ts",
                "platform/backend/src/database/migrations/0683_add_col.sql",
            ],
            base_branch="refs/heads/main",
            labels=["backport release/1.5", "backport release/1.3", "backport release/1.4"],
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
            labels=["backport release/1.2"],
        )
        self.assertTrue(any("release/1.3+" in err for err in main_errors))

        _, release_errors = inputs.evaluate_pr_inputs(
            ["platform/backend/src/database/migrations/0400_add_col.sql"],
            base_branch="release/1.2",
            labels=[],
        )
        self.assertTrue(any("release/1.3+" in err for err in release_errors))

    def test_invalid_backport_label_format_is_rejected(self):
        _, errors = inputs.evaluate_pr_inputs(
            ["platform/backend/src/database/migrations/0683_add_col.sql"],
            base_branch="main",
            labels=["backport 1.5"],
        )
        self.assertEqual(len(errors), 1)
        self.assertIn("expected 'backport release/X.Y'", errors[0])

    def test_tooling_injection_pr_can_carry_backport_label_without_triggering_sql_sim(self):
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

    def test_ts_only_schema_change_runs_drift_validation_without_triggering_sql_backport_sim(self):
        decision, errors = inputs.evaluate_pr_inputs(
            ["platform/backend/src/database/schemas/agent.ts"],
            base_branch="main",
            labels=["backport release/1.5"],
        )
        self.assertEqual(errors, [])
        self.assertTrue(decision["should_run"])
        self.assertTrue(decision["has_schema_or_sql_changes"])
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
                    '["backport release/1.5"]',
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
                    "backport_commits_json={}",
                ],
            )

            pre_13 = subprocess.run(
                [
                    "python3",
                    str(SCRIPT),
                    base,
                    head,
                    "--base-branch",
                    "main",
                    "--labels-json",
                    '["backport release/1.2"]',
                ],
                cwd=directory,
                capture_output=True,
                text=True,
            )
            self.assertEqual(pre_13.returncode, 1)
            self.assertIn("release/1.3+", pre_13.stderr)

    def test_merge_group_recovers_backport_labels_across_stacked_queue_commits_via_api(self):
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
            fe = root / "platform/frontend/src"
            mig.mkdir(parents=True)
            fe.mkdir(parents=True)
            (mig / "0000_init.sql").write_text("SELECT 1;\n")
            git("add", ".")
            git("commit", "-qm", "base")
            base = git("rev-parse", "HEAD")

            # Stacked PR #101: main-only migration (no backport labels)
            (mig / "0001_main_only.sql").write_text("CREATE TABLE main_only (id text);\n")
            git("add", ".")
            git("commit", "-qm", "feat(db): main-only table (#101)")
            c1 = git("rev-parse", "HEAD")

            # Stacked PR #102: migration backported to release/1.5 (subject lacks (#N), resolved via queue ref / commits API)
            (mig / "0002_bp_15.sql").write_text("CREATE TABLE bp_15 (id text);\n")
            git("add", ".")
            git("commit", "-qm", "fix(db): expand-only hotfix")
            c2 = git("rev-parse", "HEAD")

            # Stacked PR #103: non-migration frontend fix carrying `backport release/1.4` (must NOT trigger SQL sim on 1.4!)
            (fe / "app.tsx").write_text("export const ok = true;\n")
            git("add", ".")
            git("commit", "-qm", "fix(ui): button label (#103)")
            head = git("rev-parse", "HEAD")

            requests_seen = []
            pr_fixtures = {
                101: {"number": 101, "labels": []},
                102: {"number": 102, "labels": [{"name": "backport release/1.5"}]},
                103: {"number": 103, "labels": [{"name": "backport release/1.4"}]},
            }

            class Handler(BaseHTTPRequestHandler):
                def do_GET(self):
                    requests_seen.append(self.path)
                    if self.path == f"/repos/archestra-ai/archestra/commits/{c2}/pulls":
                        payload = [{"number": 102}]
                    elif self.path.startswith("/repos/archestra-ai/archestra/pulls/"):
                        num = int(self.path.rsplit("/", 1)[-1])
                        payload = pr_fixtures[num]
                    else:
                        self.send_response(404)
                        self.end_headers()
                        return
                    body = json.dumps(payload).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)

                def log_message(self, *_args):
                    pass

            server = HTTPServer(("127.0.0.1", 0), Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                api_url = f"http://127.0.0.1:{server.server_port}"
                res = subprocess.run(
                    [
                        "python3",
                        str(SCRIPT),
                        base,
                        head,
                        "--base-branch",
                        "refs/heads/main",
                        "--event-name",
                        "merge_group",
                        "--repo",
                        "archestra-ai/archestra",
                        "--merge-group-head-ref",
                        f"refs/heads/gh-readonly-queue/main/pr-103-{c2}",
                        "--labels-json",
                        "null",
                    ],
                    cwd=directory,
                    env={**dict(GITHUB_API_URL=api_url, GH_TOKEN="test-token"), "PATH": subprocess.os.environ["PATH"]},
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(res.returncode, 0, res.stderr)
                expected_commits_json = json.dumps({"release/1.5": [c2]}, separators=(",", ":"))
                self.assertEqual(
                    res.stdout.splitlines(),
                    [
                        "should_run=true",
                        "has_schema_or_sql_changes=true",
                        "has_migration_plumbing_changes=false",
                        "backport_targets=release/1.5",
                        f"backport_commits_json={expected_commits_json}",
                    ],
                )
                # Non-DDL PR #103 was never queried!
                self.assertNotIn("/repos/archestra-ai/archestra/pulls/103", requests_seen)

                # If PR #102 instead carried `backport release/1.2`, merge_group rejects it!
                pr_fixtures[102] = {"number": 102, "labels": [{"name": "backport release/1.2"}]}
                bad = subprocess.run(
                    [
                        "python3",
                        str(SCRIPT),
                        base,
                        head,
                        "--base-branch",
                        "refs/heads/main",
                        "--event-name",
                        "merge_group",
                        "--repo",
                        "archestra-ai/archestra",
                        "--labels-json",
                        "null",
                    ],
                    cwd=directory,
                    env={**dict(GITHUB_API_URL=api_url, GH_TOKEN="test-token"), "PATH": subprocess.os.environ["PATH"]},
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(bad.returncode, 1)
                self.assertIn("release/1.3+", bad.stderr)
            finally:
                server.shutdown()
                server.server_close()

    def test_merge_group_fails_closed_when_repo_or_pr_lookup_unavailable(self):
        with tempfile.TemporaryDirectory() as directory:
            def git(*args):
                return subprocess.check_output(
                    ["git", *args], cwd=directory, stderr=subprocess.DEVNULL
                ).decode().strip()

            git("init", "-q")
            git("config", "user.name", "CI test")
            git("config", "user.email", "test@example.invalid")
            mig = Path(directory) / "platform/backend/src/database/migrations"
            mig.mkdir(parents=True)
            (mig / "0000_init.sql").write_text("SELECT 1;\n")
            git("add", ".")
            git("commit", "-qm", "base")
            base = git("rev-parse", "HEAD")

            (mig / "0001_sql.sql").write_text("SELECT 2;\n")
            git("add", ".")
            git("commit", "-qm", "feat(db): new migration (#202)")
            head = git("rev-parse", "HEAD")

            _, errors = inputs.resolve_merge_group_backport_commits(
                base,
                head,
                repo="",
                cwd=directory,
                api_get=lambda _e: {},
            )
            self.assertEqual(len(errors), 1)
            self.assertIn("GH_REPO / --repo is missing", errors[0])


if __name__ == "__main__":
    unittest.main()
